import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:5192";
const PLAN_A = "a1111111-1111-4111-8111-111111111111";
const PLAN_B = "b1111111-1111-4111-8111-111111111111";
const PLAN_C = "c1111111-1111-4111-8111-111111111111";
const PLAN_D = "d1111111-1111-4111-8111-111111111111";
const VERSION_A = "a2222222-2222-4222-8222-222222222221";
const RUN_ID = "a3333333-3333-4333-8333-333333333333";
const NODE_ID = "a4444444-4444-4444-8444-444444444444";
const NOW = "2026-09-19T08:00:00.000Z";

declare global {
  interface Window { approvalListHeld?: boolean; releaseApprovalList?: () => void }
}

async function holdInitialPlanList(page: Page) {
  // Delay one procedure after batch decoding; sibling manuscript metadata must remain usable.
  await page.addInitScript(() => {
    const readJson = Response.prototype.json;
    Response.prototype.json = async function () {
      const body: unknown = await readJson.call(this);
      if (!window.approvalListHeld && this.url.includes("/trpc/") && Array.isArray(body)) {
        const procedures = decodeURIComponent(new URL(this.url).pathname.split("/trpc/")[1]!).split(",");
        const index = procedures.indexOf("researchPlans.list");
        const envelope = body[index] as { result?: { data: unknown } } | undefined;
        if (envelope?.result) {
          const data = envelope.result.data;
          envelope.result.data = new Promise((resolve) => { window.releaseApprovalList = () => resolve(data); });
          window.approvalListHeld = true;
        }
      }
      return body;
    };
  });
}

async function releaseInitialPlanList(page: Page) {
  await page.evaluate(async () => {
    window.releaseApprovalList?.();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

function inputAt(route: Route, index: number): Record<string, unknown> {
  const request = route.request();
  const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
  const parsed = JSON.parse(raw ?? "{}") as Record<string, unknown>;
  let value: unknown = parsed[String(index)] ?? parsed;
  for (let depth = 0; depth < 3 && value && typeof value === "object" && "json" in value; depth += 1) value = value.json;
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function planFixture(id = PLAN_A, projectId = 10, manuscriptId = 20) {
  const nodes = [
    { key: "prepare", kind: "retrieve", title: "确认研究范围", dependsOn: [] as string[], requiresUserApproval: false, instructions: "核对研究范围", maxTokens: 2000 },
    { key: "evidence", kind: "retrieve", title: "整理资料证据", dependsOn: [] as string[], requiresUserApproval: false, instructions: "整理证据", maxTokens: 3000 },
    { key: "draft", kind: "draft", title: "形成研究草稿", dependsOn: ["prepare", "evidence"], requiresUserApproval: false, instructions: "形成草稿", maxTokens: 4000 },
    { key: "review", kind: "review", title: "终点一致性复核", dependsOn: ["draft"], requiresUserApproval: true, instructions: "复核事实", maxTokens: 2000 },
    { key: "review_sources", kind: "review", title: "终点来源复核", dependsOn: ["draft"], requiresUserApproval: true, instructions: "复核来源", maxTokens: 2000 }
  ];
  return {
    id, projectId, manuscriptId, inputRevisionId: 30, title: `确认策略 ${id[0]}`, objective: `研究目标 ${id[0]}`,
    constraints: ["保留来源"], status: "active", version: 1,
    execution: { available: true, mode: "model", modelAlias: "research-fixture", confirmationHash: "e".repeat(64) },
    currentVersion: { id: id === PLAN_A ? VERSION_A : `${id[0]}2222222-2222-4222-8222-222222222221`,
      versionNo: 1, status: "draft", contentHash: "1".repeat(64), plannerSource: "deterministic", decidedAt: null,
      topologicalOrder: nodes.map((node) => node.key), plan: { nodes, sourceRequirements: ["固定资料"], constraints: ["保留来源"], budget: { maxTokens: 13000 } } }
  };
}

function nextDraft(plan: ReturnType<typeof planFixture>, required?: string[]) {
  plan.version += 1;
  plan.currentVersion = { ...plan.currentVersion,
    id: `${plan.id[0]}2222222-2222-4222-8222-${String(222222222220 + plan.version)}`,
    versionNo: plan.currentVersion.versionNo + 1, status: "draft", contentHash: String(plan.version).repeat(64),
    plan: { ...plan.currentVersion.plan, nodes: plan.currentVersion.plan.nodes.map((node) => ({ ...node,
      requiresUserApproval: required ? required.includes(node.key) : node.requiresUserApproval })) } };
}

function runFixture(mode: "root" | "multi" | "review" | "legacy" = "root") {
  const inputs = mode === "root" ? [] : [
    { nodeKey: "prepare", title: "研究范围预览", outputHash: "a".repeat(64), preview: "第一项上游：已冻结的研究范围。", truncated: false },
    { nodeKey: "evidence", title: "资料证据预览", outputHash: "b".repeat(64), preview: "第二项上游：相互冲突的证据仍保留。", truncated: true }
  ];
  const nodeKind = mode === "review" || mode === "legacy" ? "review" : mode === "root" ? "retrieve" : "draft";
  const nodeTitle = mode === "root" ? "确认研究范围" : nodeKind === "review" ? "终点一致性复核" : "形成研究草稿";
  const approvalContext = {
    upstreamTitle: inputs.at(-1)?.title ?? "", upstreamOutputHash: inputs.at(-1)?.outputHash ?? null,
    preview: inputs.at(-1)?.preview ?? "", approvalHash: "c".repeat(64),
    ...(mode === "legacy" ? {} : { nodeTitle, nodeKind, instruction: `核对「${nodeTitle}」的步骤要求，保留资料中的矛盾。`, inputs,
      frozenInput: { revisionId: 30, sourceSnapshotCount: 3 } })
  };
  return {
    id: RUN_ID, sessionId: "agent-900401", status: "waiting_for_user", phase: "node_approval", currentStep: 0, maxSteps: 5,
    toolCallCount: 0, maxToolCalls: 8, version: 7, terminationReason: null, errorCategory: null, answer: null,
    lastEventId: 0, createdAt: NOW, updatedAt: NOW, startedAt: NOW, completedAt: null,
    researchContext: { projectId: 10, manuscriptId: 20, inputRevisionId: 30, outputProposalId: null,
      planId: 1, planVersionId: 1, sourceSnapshotIds: [1, 2, 3], contextPacketBound: false, contextPacketHash: null },
    planNodes: [{ id: NODE_ID, key: mode === "root" ? "prepare" : nodeKind, title: nodeTitle, kind: nodeKind,
      status: "waiting_for_user", ordinal: 0, dependencyKeys: inputs.map((input) => input.nodeKey), attempt: 0, maxAttempts: 3,
      maxTokens: 3000, usedInputTokens: 0, usedOutputTokens: 0, maxWallTimeMs: 240000, activeWallTimeMs: 0,
      outputHash: null, version: 2, waitingReason: "node_approval", approvalContext, errorCategory: null, errorSummary: null }]
  };
}

function deferred() {
  let release: () => void = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function installApi(page: Page, options: { role?: string; status?: string; archived?: boolean; mode?: Parameters<typeof runFixture>[0]; packet?: boolean } = {}) {
  const plans = [planFixture(), planFixture(PLAN_B, 11, 22), planFixture(PLAN_C, 10, 21)];
  if (options.status) plans[0]!.currentVersion.status = options.status;
  if (options.archived) plans[0]!.status = "archived";
  const run = runFixture(options.mode);
  const mutations: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const pageErrors: string[] = [];
  const receipts = new Map<string, { payload: string; plan: ReturnType<typeof planFixture> }>();
  let policyGate: ReturnType<typeof deferred> | null = null;
  let createGate: ReturnType<typeof deferred> | null = null;
  let planChangeGate: { procedure: string; gate: ReturnType<typeof deferred> } | null = null;
  let dropCommittedResponse = false;
  let failCount = 0;
  const planFailures = new Map<string, boolean>();
  let packetAvailable = options.packet ?? false;
  const success = (data: unknown) => ({ result: { data } });
  const failure = (message: string, procedure: string) => ({ error: { message, code: -32009, data: { code: "CONFLICT", httpStatus: 409, path: procedure } } });
  page.on("pageerror", (cause) => pageErrors.push(cause.message));
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900401", name: "节点确认测试", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "plan-approval-fixture-token");
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.includes("/trpc/")) {
      if (url.origin === BASE_URL) await route.continue();
      else await route.abort("blockedbyclient");
      return;
    }
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const responses: unknown[] = [];
    for (const [index, procedure] of procedures.entries()) {
      const input = inputAt(route, index);
      if (route.request().method() === "POST") mutations.push({ procedure, input });
      const plan = plans.find((item) => item.id === input.planId) ?? plans[0]!;
      const contentFailure = planFailures.get(procedure);
      planFailures.delete(procedure);
      const pendingList = procedure === "researchPlans.list" ? structuredClone({ items: plans.filter((item) => item.projectId === input.projectId && item.manuscriptId === input.manuscriptId) }) : null;
      if (planChangeGate?.procedure === procedure) {
        const { gate } = planChangeGate;
        planChangeGate = null;
        await gate.wait;
      }
      if (contentFailure !== undefined) {
        responses.push({ error: { message: "研究计划内容暂不可读取，请核对来源。", code: -32009,
          data: { code: "CONFLICT", httpStatus: 409, path: procedure,
            ...(contentFailure ? { businessReason: "research_plan_content_unavailable" } : {}) } } });
        continue;
      }
      if (procedure === "researchPlans.create") {
        const created = planFixture(PLAN_D, Number(input.projectId), Number(input.manuscriptId));
        created.objective = String(input.objective);
        plans.unshift(created);
        const gate = createGate;
        if (gate) { createGate = null; await gate.wait; }
        responses.push(success({ plan: created, created: true })); continue;
      }
      if (procedure === "researchPlans.setApprovalPolicy") {
        if (failCount > 0) { failCount -= 1; responses.push(failure("暂时无法保存，请保留选择后重试", procedure)); continue; }
        const { requestKey, ...payload } = input;
        const key = String(requestKey);
        const previous = receipts.get(key);
        if (previous) {
          responses.push(previous.payload === JSON.stringify(payload) ? success({ plan: previous.plan, created: false }) : failure("请求内容不一致", procedure));
          continue;
        }
        if (plan.version !== input.expectedPlanVersion || plan.currentVersion.id !== input.parentVersionId || plan.currentVersion.contentHash !== input.parentContentHash) {
          responses.push(failure("计划版本已变化，请刷新后重新核对", procedure)); continue;
        }
        nextDraft(plan, input.requiredNodeKeys as string[]);
        const snapshot = structuredClone(plan);
        receipts.set(key, { payload: JSON.stringify(payload), plan: snapshot });
        const gate = policyGate;
        if (gate) { policyGate = null; await gate.wait; }
        if (dropCommittedResponse) { dropCommittedResponse = false; responses.push(failure("提交结果暂时无法确认，请保留选择后重试", procedure)); continue; }
        responses.push(success({ plan: snapshot, created: true })); continue;
      }
      if (procedure === "researchPlans.decide") {
        plan.currentVersion.status = "approved";
        plan.version += 1;
        responses.push(success({ plan })); continue;
      }
      if (procedure === "researchPlans.revise") {
        nextDraft(plan);
        responses.push(success({ plan, created: true })); continue;
      }
      if (procedure === "agentRuns.decideNode") {
        run.status = "pending";
        run.version += 1;
        run.planNodes[0]!.status = "ready";
        responses.push(success({ run })); continue;
      }
      const data: Record<string, unknown> = {
        "auth.oauthMe": { user: null }, "localAuth.currentUser": { id: 900401, name: "节点确认测试", role: "user" },
        "researchProjects.list": { items: [10, 11].map((id) => ({ id, title: `确认项目 ${id}`, role: options.role ?? "owner" })) },
        "researchManuscripts.list": { items: (input.projectId === 11 ? [22] : [20, 21]).map((id) => ({ id, title: `确认文稿 ${id}`, version: 1, currentRevisionId: 30 })) },
        "researchManuscripts.byId": { id: input.manuscriptId, version: 1, currentRevision: { id: 30 } },
        "researchManuscripts.revisionById": { sections: [] },
        "researchPlans.list": pendingList,
        "agentRuns.list": { items: [run] }, "agentRuns.status": { run }, "agentRuns.events": { items: [], cursor: 0, terminal: false },
        "researchCorpora.list": { items: [] },
        "researchContextPackets.list": { items: packetAvailable ? [{ id: PLAN_D, planVersionId: plan.currentVersion.id,
          planContentHash: plan.currentVersion.contentHash, status: "ready" }] : [] },
        "researchContextPackets.byId": { packet: { id: PLAN_D, effectiveStatus: "ready", contentAvailable: true,
          packetHash: "d".repeat(64), usedTokens: 100, maxTokens: 16000, selectedCount: 1, candidateCount: 1,
          selectedSourceCount: 1, eligibleSourceCount: 1 }, items: [{ ordinal: 0, itemHash: "c".repeat(64), decision: "selected",
          reason: "selected_direct", sourceTitle: "来源证据缓存", estimatedTokens: 100, excerpt: "来源撤回后应隐藏的证据。" }] }
      };
      responses.push(success(data[procedure] ?? null));
    }
    await route.fulfill({ contentType: "application/json", headers: {
      "access-control-allow-origin": new URL(BASE_URL).origin, "access-control-allow-credentials": "true"
    }, body: JSON.stringify(responses) });
  });
  return {
    plans, mutations, pageErrors,
    stale() { nextDraft(plans[0]!); },
    fail(count = 1) { failCount = count; },
    failPlan(procedure: string, unavailable = true) { planFailures.set(procedure, unavailable); },
    removePacket() { packetAvailable = false; },
    loseReceipt() { dropCommittedResponse = true; },
    holdPolicy() { policyGate = deferred(); return policyGate; },
    holdCreate() { createGate = deferred(); return createGate; },
    holdPlanChange(procedure: string) { const gate = deferred(); planChangeGate = { procedure, gate }; return gate; }
  };
}

const policyFor = (page: Page) => page.getByRole("group", { name: "计划执行前确认设置" });
const planFor = (page: Page) => page.getByRole("region", { name: "研究计划审批" });

async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const labels = policyFor(page).locator("label");
  for (const label of await labels.all()) expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
}

test.describe.configure({ retries: 0 });
for (const device of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(device.name, () => {
    test.use({ baseURL: BASE_URL, viewport: { width: device.width, height: device.height }, hasTouch: device.touch, serviceWorkers: "block" });
    const activate = (locator: Locator) => device.touch ? locator.tap() : locator.click();

    test("任意节点含root可配置、终点review强制确认、未保存阻止批准修订、保存新版本并刷新", async ({ page }, testInfo) => {
      const api = await installApi(page);
      const before = structuredClone(api.plans[0]!.currentVersion.plan);
      await page.goto("/agent");
      const policy = policyFor(page);
      await expect(policy.getByRole("checkbox")).toHaveCount(5);
      await expect(policy.getByRole("checkbox", { name: "终点一致性复核执行前确认" })).toBeChecked();
      await expect(policy.getByRole("checkbox", { name: "终点一致性复核执行前确认" })).toBeDisabled();
      await expect(policy.getByRole("checkbox", { name: "终点来源复核执行前确认" })).toBeChecked();
      await expect(policy.getByRole("checkbox", { name: "终点来源复核执行前确认" })).toBeDisabled();
      const save = policy.getByRole("button", { name: "保存确认设置" });
      await expect(save).toBeDisabled();
      await planFor(page).getByLabel("修订说明").fill("补充步骤约束");
      await activate(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" }));
      await activate(policy.getByRole("checkbox", { name: "形成研究草稿执行前确认" }));
      await expect(planFor(page).getByRole("button", { name: "批准并锁定 v1" })).toBeDisabled();
      await expect(planFor(page).getByRole("button", { name: "生成新计划版本" })).toBeDisabled();
      await expectFits(page);
      await planFor(page).screenshot({ path: testInfo.outputPath("policy-dirty.png") });
      await activate(save);
      await expect(planFor(page)).toContainText("研究计划 v2");
      await expect(policy.getByRole("button", { name: "保存确认设置" })).toBeDisabled();
      await expect(planFor(page).getByRole("button", { name: "批准并锁定 v2" })).toBeEnabled();
      await expect(planFor(page).getByRole("button", { name: "生成新计划版本" })).toBeEnabled();
      await expect(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" })).toBeEnabled();
      await expect(policy.getByRole("status")).toHaveCount(0);
      expect(api.mutations[0]!.input).toEqual({ projectId: 10, planId: PLAN_A, expectedPlanVersion: 1,
        parentVersionId: VERSION_A, parentContentHash: "1".repeat(64), requiredNodeKeys: ["draft", "prepare", "review", "review_sources"],
        requestKey: expect.stringMatching(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i) });
      const stripApproval = (value: typeof before) => ({ ...value, nodes: value.nodes.map(({ requiresUserApproval: _approval, ...node }) => node) });
      expect(stripApproval(api.plans[0]!.currentVersion.plan)).toEqual(stripApproval(before));
      await page.reload();
      await expect(planFor(page)).toContainText("研究计划 v2");
      await expect(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" })).toBeChecked();
      await expect(policy.getByRole("checkbox", { name: "形成研究草稿执行前确认" })).toBeChecked();
      await activate(planFor(page).getByRole("button", { name: "批准并锁定 v2" }));
      await expect(planFor(page).getByRole("checkbox", { name: /同意将本任务/ })).not.toBeChecked();
      await expect(planFor(page).getByRole("button", { name: "按 v2 启动（未绑定上下文包）" })).toBeDisabled();
      expect(api.mutations.map((item) => item.procedure)).toEqual(["researchPlans.setApprovalPolicy", "researchPlans.decide"]);
      expect(api.mutations[1]!.input).toMatchObject({ planVersionId: api.plans[0]!.currentVersion.id, contentHash: "2".repeat(64) });
      expect(api.pageErrors).toEqual([]);
    });

    test("409保留选择和冻结版本，相同payload复用key，改变选择更换key，撤销解除阻止", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const policy = policyFor(page);
      await activate(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" }));
      api.stale();
      await activate(policy.getByRole("button", { name: "保存确认设置" }));
      await expect(policy.getByRole("alert")).toContainText("计划版本已变化");
      await expect(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" })).toBeChecked();
      await expect(planFor(page)).toContainText("研究计划 v1");
      await activate(policy.getByRole("button", { name: "保存确认设置" }));
      await expect.poll(() => api.mutations.length).toBe(2);
      expect(api.mutations[1]!.input).toEqual(api.mutations[0]!.input);
      await activate(policy.getByRole("checkbox", { name: "形成研究草稿执行前确认" }));
      await activate(policy.getByRole("button", { name: "保存确认设置" }));
      await expect.poll(() => api.mutations.length).toBe(3);
      expect(api.mutations[2]!.input.requestKey).not.toBe(api.mutations[1]!.input.requestKey);
      expect(api.mutations[2]!.input.expectedPlanVersion).toBe(1);
      await activate(policy.getByRole("button", { name: "撤销未保存选择" }));
      await expect(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" })).not.toBeChecked();
      await expect(planFor(page).getByRole("button", { name: "批准并锁定 v1" })).toBeEnabled();
    });

    test("提交已保存但回包失败时原key重放接纳同一新版本", async ({ page }) => {
      const api = await installApi(page);
      api.loseReceipt();
      await page.goto("/agent");
      const policy = policyFor(page);
      await activate(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" }));
      await activate(policy.getByRole("button", { name: "保存确认设置" }));
      await expect(policy.getByRole("alert")).toContainText("提交结果暂时无法确认");
      await activate(policy.getByRole("button", { name: "保存确认设置" }));
      await expect(planFor(page)).toContainText("研究计划 v2");
      expect(api.mutations[1]!.input).toEqual(api.mutations[0]!.input);
      expect(api.plans[0]!.currentVersion.versionNo).toBe(2);
    });

    for (const readonly of [{ role: "viewer" }, { status: "approved" }, { archived: true }]) {
      test(`只读配置 ${JSON.stringify(readonly)}`, async ({ page }) => {
        const api = await installApi(page, readonly);
        await page.goto("/agent");
        const policy = policyFor(page);
        await expect(policy.getByRole("checkbox")).toHaveCount(5);
        for (const checkbox of await policy.getByRole("checkbox").all()) await expect(checkbox).toBeDisabled();
        await expect(policy.getByRole("button", { name: "保存确认设置" })).toHaveCount(0);
        expect(api.mutations).toEqual([]);
      });
    }

    test("editor可保存；切换项目和计划清理选择并隔离迟到保存响应", async ({ page }) => {
      const api = await installApi(page, { role: "editor" });
      await page.goto("/agent");
      const policy = policyFor(page);
      await activate(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" }));
      await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption("21");
      await expect(planFor(page)).toContainText("研究目标 c");
      await expect(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" })).not.toBeChecked();
      await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption("20");
      await expect(planFor(page)).toContainText("研究目标 a");
      await expect(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" })).not.toBeChecked();
      await activate(policy.getByRole("checkbox", { name: "形成研究草稿执行前确认" }));
      const gate = api.holdPolicy();
      try {
        await activate(policy.getByRole("button", { name: "保存确认设置" }));
        await expect.poll(() => api.mutations.length).toBe(1);
        await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption("11");
        await expect(planFor(page)).toContainText("研究目标 b");
        const late = page.waitForResponse((response) => response.url().includes("researchPlans.setApprovalPolicy"));
        gate.release();
        await late;
        await expect(planFor(page)).toContainText("研究目标 b");
        await expect(planFor(page)).toContainText("研究计划 v1");
        await expect(policy.getByRole("checkbox", { name: "形成研究草稿执行前确认" })).not.toBeChecked();
        await activate(policy.getByRole("checkbox", { name: "确认研究范围执行前确认" }));
        await activate(policy.getByRole("button", { name: "保存确认设置" }));
        await expect(planFor(page)).toContainText("研究计划 v2");
        expect(api.mutations[1]!.input).toMatchObject({ projectId: 11, planId: PLAN_B });
        expect(api.pageErrors).toEqual([]);
      } finally { gate.release(); }
    });

    for (const operation of [
      { name: "批准", procedure: "researchPlans.decide", button: "批准并锁定 v1" },
      { name: "修订", procedure: "researchPlans.revise", button: "生成新计划版本" },
      { name: "确认策略保存", procedure: "researchPlans.setApprovalPolicy", button: "保存确认设置" }
    ]) {
      test(`同一选择计划操作互斥 ${operation.name}与生成双向阻止且结束后解锁`, async ({ page }) => {
        const api = await installApi(page);
        const change = api.holdPlanChange(operation.procedure);
        const create = api.holdCreate();
        try {
          await page.goto("/agent");
          await page.getByLabel("任务目标", { exact: true }).fill("操作完成后生成新计划 B");
          await planFor(page).getByLabel("修订说明").fill("补充新约束");
          if (operation.procedure === "researchPlans.setApprovalPolicy") {
            await activate(policyFor(page).getByRole("checkbox", { name: "确认研究范围执行前确认" }));
          }
          await activate(planFor(page).getByRole("button", { name: operation.button, exact: true }));
          await expect.poll(() => api.mutations.length).toBe(1);
          const generate = page.getByRole("button", { name: "生成可审阅计划", exact: true });
          await expect(generate).toBeDisabled();
          // An implicit form submission must also be rejected by the handler.
          await page.locator("form").first().evaluate((form: HTMLFormElement) => form.requestSubmit());
          expect(api.mutations.map((item) => item.procedure)).toEqual([operation.procedure]);
          await expect(page.getByRole("combobox", { name: "论文项目", exact: true })).toBeEnabled();
          await expect(page.getByRole("combobox", { name: "文稿", exact: true })).toBeEnabled();
          change.release();
          await expect(generate).toBeEnabled();
          await planFor(page).getByLabel("修订说明").fill("下一次修订说明");
          await expect(planFor(page).getByRole("button", { name: "生成新计划版本", exact: true })).toBeEnabled();
          if (operation.procedure === "researchPlans.decide") {
            await planFor(page).getByRole("checkbox", { name: /同意将本任务/ }).check();
            await expect(planFor(page).getByRole("button", { name: "按 v1 启动（未绑定上下文包）" })).toBeEnabled();
          }
          await activate(generate);
          await expect.poll(() => api.mutations.length).toBe(2);
          await expect(planFor(page).getByRole("button", { name: "生成新计划版本", exact: true })).toBeDisabled();
          if (operation.procedure === "researchPlans.decide") {
            await expect(planFor(page).getByRole("button", { name: "按 v1 启动（未绑定上下文包）" })).toBeDisabled();
          } else {
            await expect(planFor(page).getByRole("button", { name: "批准并锁定 v2" })).toBeDisabled();
            await expect(policyFor(page).getByRole("checkbox", { name: "形成研究草稿执行前确认" })).toBeDisabled();
          }
          await expect(page.getByRole("combobox", { name: "论文项目", exact: true })).toBeEnabled();
          create.release();
          await expect(planFor(page)).toContainText("操作完成后生成新计划 B");
          await expect(generate).toBeEnabled();
          await expect(planFor(page).getByRole("button", { name: "批准并锁定 v1" })).toBeEnabled();
          await expect(policyFor(page).getByRole("checkbox", { name: "形成研究草稿执行前确认" })).toBeEnabled();
          await expect(policyFor(page).getByRole("status")).toHaveCount(0);
          expect(api.mutations.map((item) => item.procedure)).toEqual([operation.procedure, "researchPlans.create"]);
          expect(api.pageErrors).toEqual([]);
        } finally { change.release(); create.release(); }
      });
    }

    for (const order of ["list-first", "create-first"] as const) {
      test(`同一选择生成新计划使首次旧list失效 ${order}`, async ({ page }) => {
        const api = await installApi(page);
        await holdInitialPlanList(page);
        const create = api.holdCreate();
        try {
          await page.goto("/agent");
          await page.waitForFunction(() => window.approvalListHeld);
          await page.getByLabel("任务目标", { exact: true }).fill("新生成的权威研究计划");
          await activate(page.getByRole("button", { name: "生成可审阅计划" }));
          await expect.poll(() => api.mutations.length).toBe(1);
          if (order === "list-first") {
            await releaseInitialPlanList(page);
            await expect(planFor(page)).toHaveCount(0);
          }
          create.release();
          await expect(planFor(page)).toContainText("新生成的权威研究计划");
          if (order === "create-first") await releaseInitialPlanList(page);
          await expect(planFor(page)).toContainText("新生成的权威研究计划");
          await expect(planFor(page)).not.toContainText("研究目标 a");
          await expect(policyFor(page).getByRole("button", { name: "保存确认设置" })).toBeDisabled();
          await expect(planFor(page).getByRole("button", { name: "批准并锁定 v1" })).toBeEnabled();
          expect(api.mutations.map((item) => item.procedure)).toEqual(["researchPlans.create"]);
          expect(api.pageErrors).toEqual([]);
        } finally { create.release(); }
      });
    }

    async function invokePlanOperation(page: Page, procedure: string) {
      if (procedure === "researchPlans.list") await activate(page.getByRole("button", { name: "刷新", exact: true }));
      else if (procedure === "researchPlans.create") await activate(page.getByRole("button", { name: "生成可审阅计划", exact: true }));
      else if (procedure === "researchPlans.decide") await activate(planFor(page).getByRole("button", { name: "批准并锁定 v1" }));
      else if (procedure === "researchPlans.revise") await activate(planFor(page).getByRole("button", { name: "生成新计划版本" }));
      else if (procedure === "researchPlans.startRun") {
        await planFor(page).getByRole("checkbox", { name: /同意将本任务/ }).check();
        await activate(planFor(page).getByRole("button", { name: /按 v1.*启动/ }));
      } else {
        await policyFor(page).getByRole("checkbox", { name: "形成研究草稿执行前确认" }).check();
        await activate(policyFor(page).getByRole("button", { name: "保存确认设置" }));
      }
    }

    for (const procedure of ["researchPlans.list", "researchPlans.create", "researchPlans.decide", "researchPlans.revise", "researchPlans.startRun", "researchPlans.setApprovalPolicy"]) {
      test(`内容不可读reason清理计划缓存 ${procedure}`, async ({ page }) => {
        const approved = procedure === "researchPlans.startRun" || procedure === "researchPlans.list";
        const api = await installApi(page, { status: approved ? "approved" : "draft", packet: approved });
        await page.goto("/agent"); await expect(planFor(page)).toContainText("研究目标 a");
        await page.getByLabel("任务目标", { exact: true }).fill("用户未提交的目标");
        await planFor(page).getByLabel("修订说明", { exact: true }).fill("用户未提交的修订意见");
        if (approved) {
          await expect(page.getByRole("region", { name: "研究上下文包" })).toContainText("来源证据缓存");
          await planFor(page).getByRole("checkbox", { name: /同意将本任务/ }).check();
        }
        api.failPlan(procedure);
        await invokePlanOperation(page, procedure);
        await expect(planFor(page)).toHaveCount(0);
        await expect(page.getByRole("region", { name: "研究上下文包" })).toHaveCount(0);
        await expect(page.getByRole("alert")).toContainText("研究计划内容暂不可读取");
        await expect(page.getByRole("textbox", { name: "任务目标", exact: true })).toHaveValue("用户未提交的目标");
        api.removePacket();
        await activate(page.getByRole("button", { name: "刷新", exact: true }));
        await expect(planFor(page)).toContainText("研究目标 a");
        await expect(planFor(page).getByRole("textbox", { name: "修订说明", exact: true })).toHaveValue("用户未提交的修订意见");
        await expect(page.getByRole("alert")).toHaveCount(0);
        if (approved) {
          await expect(planFor(page).getByRole("checkbox", { name: /同意将本任务/ })).not.toBeChecked();
          await expect(planFor(page).getByRole("button", { name: "按 v1 启动（未绑定上下文包）" })).toBeDisabled();
          await expect(planFor(page)).not.toContainText("来源证据缓存");
        }
        expect(api.pageErrors).toEqual([]);
      });
    }

    test("内容不可读相同文案无reason的普通冲突保留计划输入及确认选择", async ({ page }) => {
      const api = await installApi(page); await page.goto("/agent");
      await expect(planFor(page)).toContainText("研究目标 a");
      await page.getByLabel("任务目标", { exact: true }).fill("用户原目标");
      await planFor(page).getByLabel("修订说明", { exact: true }).fill("用户修订意见");
      api.failPlan("researchPlans.revise", false);
      await invokePlanOperation(page, "researchPlans.revise");
      await expect(page.getByRole("alert")).toContainText("研究计划内容暂不可读取");
      await expect(planFor(page)).toContainText("研究目标 a");
      await expect(planFor(page).getByRole("textbox", { name: "修订说明", exact: true })).toHaveValue("用户修订意见");
      api.failPlan("researchPlans.setApprovalPolicy", false);
      await invokePlanOperation(page, "researchPlans.setApprovalPolicy");
      await expect(policyFor(page).getByRole("alert")).toContainText("研究计划内容暂不可读取");
      await expect(policyFor(page).getByRole("checkbox", { name: "形成研究草稿执行前确认" })).toBeChecked();
      await expect(page.getByRole("textbox", { name: "任务目标", exact: true })).toHaveValue("用户原目标");
      api.failPlan("researchPlans.list", false);
      await invokePlanOperation(page, "researchPlans.list");
      await expect(policyFor(page).getByRole("checkbox", { name: "形成研究草稿执行前确认" })).toBeChecked();
      expect(api.pageErrors).toEqual([]);
    });

    for (const procedure of ["researchPlans.list", "researchPlans.startRun", "researchPlans.setApprovalPolicy", "researchPlans.revise"]) {
      test(`内容不可读迟到错误不清理新选择 ${procedure}`, async ({ page }) => {
        const api = await installApi(page, { status: procedure === "researchPlans.startRun" ? "approved" : "draft" });
        await page.goto("/agent"); await expect(planFor(page)).toContainText("研究目标 a");
        await planFor(page).getByLabel("修订说明", { exact: true }).fill("旧修订意见");
        api.failPlan(procedure);
        const held = api.holdPlanChange(procedure);
        const sent = page.waitForRequest((request) => decodeURIComponent(new URL(request.url()).pathname).includes(procedure));
        await invokePlanOperation(page, procedure);
        const request = await sent;
        const returned = page.waitForResponse((response) => response.request() === request);
        await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption("11");
        await expect(planFor(page)).toContainText("研究目标 b");
        await planFor(page).getByRole("textbox", { name: "修订说明", exact: true }).fill("新选择的修订意见");
        held.release(); await returned;
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(planFor(page)).toContainText("研究目标 b");
        await expect(planFor(page).getByRole("textbox", { name: "修订说明", exact: true })).toHaveValue("新选择的修订意见");
        await expect(page.getByRole("alert")).toHaveCount(0);
        expect(api.pageErrors).toEqual([]);
      });
    }

    test("内容不可读后旧list成功不得重新灌入缓存", async ({ page }) => {
      const api = await installApi(page); await page.goto("/agent");
      await expect(planFor(page)).toContainText("研究目标 a");
      await planFor(page).getByLabel("修订说明", { exact: true }).fill("保留的用户修订意见");
      const held = api.holdPlanChange("researchPlans.list");
      const sent = page.waitForRequest((request) => request.url().includes("researchPlans.list"));
      await invokePlanOperation(page, "researchPlans.list");
      const request = await sent;
      const returned = page.waitForResponse((response) => response.request() === request);
      api.failPlan("researchPlans.revise");
      await invokePlanOperation(page, "researchPlans.revise");
      await expect(planFor(page)).toHaveCount(0);
      held.release(); await returned;
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(planFor(page)).toHaveCount(0);
      await expect(page.getByRole("alert")).toContainText("研究计划内容暂不可读取");
      expect(api.pageErrors).toEqual([]);
    });

    for (const procedure of ["researchPlans.decide", "researchPlans.setApprovalPolicy"]) {
      test(`内容不可读后旧mutation成功不得重新灌入缓存 ${procedure}`, async ({ page }) => {
        const api = await installApi(page); await page.goto("/agent"); await expect(planFor(page)).toContainText("研究目标 a");
        const held = api.holdPlanChange(procedure);
        const sent = page.waitForRequest((request) => request.url().includes(procedure));
        await invokePlanOperation(page, procedure);
        const request = await sent;
        const returned = page.waitForResponse((response) => response.request() === request);
        api.failPlan("researchPlans.list");
        await invokePlanOperation(page, "researchPlans.list");
        await expect(planFor(page)).toHaveCount(0);
        held.release(); await returned;
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(planFor(page)).toHaveCount(0);
        await expect(page.getByRole("alert")).toContainText("研究计划内容暂不可读取");
        expect(api.pageErrors).toEqual([]);
      });
    }

    for (const mode of ["root", "multi", "review", "legacy"] as const) {
      test(`执行确认展示实际节点和全部输入 ${mode}`, async ({ page }, testInfo) => {
        const api = await installApi(page, { mode });
        await page.goto("/agent");
        const gate = page.getByLabel("节点人工确认");
        await expect(gate).toContainText("固定文稿版本 #30 · 资料快照 3 份");
        if (mode === "root") {
          await expect(gate).toContainText("此步骤没有上游输出");
          await expect(gate).toContainText("确认研究范围");
          await expect(gate).not.toContainText("上游「」");
          await expect(gate.getByRole("region")).toHaveCount(0);
        } else if (mode !== "legacy") {
          await expect(gate.getByRole("region", { name: "上游输入 研究范围预览" })).toContainText("第一项上游");
          await expect(gate.getByRole("region", { name: "上游输入 资料证据预览" })).toContainText("第二项上游");
          await expect(gate.getByRole("region", { name: "上游输入 资料证据预览" })).toContainText("预览已截取");
          await expect(gate).toContainText("a".repeat(64));
          await expect(gate).toContainText("b".repeat(64));
        } else await expect(gate).toContainText("第二项上游");
        if (mode !== "legacy") await expect(gate).toContainText("步骤要求：");
        await expectFits(page);
        await gate.screenshot({ path: testInfo.outputPath(`${mode}-approval.png`) });
        await activate(gate.getByRole("button", { name: mode === "review" || mode === "legacy" ? "批准并继续复核" : "批准并执行此步骤" }));
        await expect(gate).toHaveCount(0);
        expect(api.mutations).toHaveLength(1);
        expect(api.mutations[0]!.input).toMatchObject({ id: RUN_ID, nodeId: NODE_ID, expectedRunVersion: 7,
          expectedNodeVersion: 2, approvalHash: "c".repeat(64), decision: "approve" });
        expect(api.mutations[0]!.input.reason).toContain(mode === "root" ? "确认研究范围" : mode === "multi" ? "形成研究草稿" : "终点一致性复核");
        expect(api.pageErrors).toEqual([]);
      });
    }
  });
}
