import { expect, test, type Page, type Route } from "@playwright/test";

type RunStatus = "pending" | "running" | "waiting_for_user" | "completed" | "failed" | "cancelled";
type NodeStatus = "pending" | "ready" | "running" | "waiting_for_user" | "succeeded" | "failed" | "cancelled" | "superseded";
type NodeMock = { id: string; key: string; title: string; kind: string; status: NodeStatus; ordinal: number; dependencyKeys: string[]; attempt: number; maxAttempts: number; maxTokens: number; usedInputTokens: number; usedOutputTokens: number; maxWallTimeMs: number; activeWallTimeMs: number; outputHash: string | null; version: number; waitingReason: string | null; approvalContext: null | { upstreamTitle: string; upstreamOutputHash: string; approvalHash: string; preview: string }; errorCategory: null; errorSummary: null };
type Run = {
  id: string; sessionId: string; status: RunStatus; phase: string;
  currentStep: number; maxSteps: number; toolCallCount: number; maxToolCalls: number;
  terminationReason: string | null; errorCategory: string | null; answer: string | null;
  lastEventId: number; createdAt: string; updatedAt: string; startedAt: string | null; completedAt: string | null;
  version: number;
  researchContext: null | { projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: number | null; planId: number | null; planVersionId: number | null; sourceSnapshotIds: number[] };
  planNodes: NodeMock[];
};
type PlanMock = {
  id: string; projectId: number; manuscriptId: number; inputRevisionId: number;
  title: string; objective: string; constraints: string[]; status: string; version: number;
  currentVersion: {
    id: string; versionNo: number; status: string; contentHash: string; decidedAt: string | null;
    plannerSource: "deterministic" | "model" | "deterministic_fallback";
    plan: { constraints: string[]; sourceRequirements: string[]; nodes: { key: string; title: string; kind: string; dependsOn: string[] }[] };
    topologicalOrder: string[];
  };
};

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const PACKET_ID = "66666666-6666-4666-8666-666666666666";
const PACKET_HASH = "e".repeat(64);
const now = "2026-08-04T14:00:00.000Z";

function baseRun(status: RunStatus = "running"): Run {
  const terminal = ["completed", "failed", "cancelled"].includes(status);
  return {
    id: RUN_ID, sessionId: "agent-900001", status,
    phase: status === "running" ? "tool" : status,
    currentStep: status === "running" ? 1 : 2,
    maxSteps: 6, toolCallCount: status === "running" ? 1 : 2, maxToolCalls: 4,
    terminationReason: terminal ? status : null,
    errorCategory: null,
    answer: status === "completed" ? "### 已核验结果\n- 《测试学报》来自平台只读期刊库。" : null,
    lastEventId: terminal ? 4 : 2, version: 1, researchContext: null, planNodes: [],
    createdAt: now, updatedAt: now, startedAt: now, completedAt: terminal ? now : null
  };
}

function procedureInput(route: Route, index: number): Record<string, unknown> {
  try {
    const request = route.request();
    const raw = request.method() === "GET"
      ? new URL(request.url()).searchParams.get("input")
      : request.postData();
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

async function installAgentApi(page: Page, options: { completeAutomatically: boolean; withPlanWorkflow?: boolean; humanGate?: boolean; contextPacket?: boolean; delayManuscriptById?: boolean }) {
  let run: Run | null = null;
  let plan: PlanMock | null = null;
  let lastStartRunInput: Record<string, unknown> | null = null;
  let genericStartCount = 0;
  let statusReads = 0;
  const events = [
    { id: 1, type: "status", payload: { stage: "任务已创建" }, createdAt: now },
    { id: 2, type: "status", payload: { stage: "正在执行只读工具：journals" }, createdAt: now }
  ];

  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "Agent 测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "agent-e2e-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = await Promise.all(procedures.map(async (procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900001, name: "Agent 测试用户", role: "user" };
      if (procedure === "researchProjects.list") return { items: options.withPlanWorkflow ? [{ id: 10, title: "测试论文项目", role: "owner" }] : [] };
      if (procedure === "researchCorpora.list") return { items: options.contextPacket ? [{ id: 50, name: "核心文献集" }] : [] };
      if (procedure === "researchManuscripts.list") return { items: [{ id: 20, title: "测试文稿", version: 1, currentRevisionId: 30 }] };
      if (procedure === "researchManuscripts.byId") {
        if (options.delayManuscriptById) await new Promise((resolve) => setTimeout(resolve, 800));
        return { id: 20, version: 1, currentRevision: { id: 30 }, sections: [] };
      }
      if (procedure === "researchManuscripts.revisionById") return { sections: [] };
      if (procedure === "researchPlans.list") return { items: plan ? [plan] : [] };
      if (procedure === "researchPlans.create") {
        plan = {
          id: "22222222-2222-4222-8222-222222222222", projectId: 10, manuscriptId: 20, inputRevisionId: 30,
          title: String(input.title), objective: String(input.objective), constraints: [], status: "active", version: 1,
          currentVersion: {
            id: "33333333-3333-4333-8333-333333333333", versionNo: 1, status: "draft", contentHash: "a".repeat(64),
            plannerSource: "model",
            plan: { constraints: [], sourceRequirements: [], nodes: [
              { key: "retrieve", title: "检索与冻结证据", kind: "retrieve", dependsOn: [] },
              { key: "draft", title: "研究文本起草", kind: "draft", dependsOn: ["retrieve"] }
            ] }, topologicalOrder: ["retrieve", "draft"], decidedAt: null
          }
        };
        return { plan, created: true };
      }
      if (procedure === "researchPlans.revise") {
        plan = { ...plan!, objective: String(input.objective), version: 2, currentVersion: {
          ...plan!.currentVersion, id: "44444444-4444-4444-8444-444444444444", versionNo: 2,
          contentHash: "b".repeat(64), status: "draft", plannerSource: "deterministic"
        } };
        return { plan, created: true };
      }
      if (procedure === "researchPlans.decide") {
        plan = { ...plan!, currentVersion: { ...plan!.currentVersion, status: "approved", decidedAt: now } };
        return { plan };
      }
      if (procedure === "researchContextPackets.list") return { items: [] };
      if (procedure === "researchContextPackets.create") return {
        packet: {
          id: PACKET_ID, projectId: 10, status: "ready", version: 1,
          planContentHash: plan!.currentVersion.contentHash, query: String(input.query),
          policyVersion: "research-context-evidence-v1", tokenizerVersion: "deterministic-mixed-v1",
          maxTokens: Number(input.maxTokens), usedTokens: 640, candidateCount: 3, selectedCount: 2,
          eligibleSourceCount: 1, selectedSourceCount: 1, packetHash: PACKET_HASH,
          completedAt: now, createdAt: now
        }, idempotent: false
      };
      if (procedure === "researchContextPackets.byId") return {
        packet: {
          id: PACKET_ID, projectId: 10, status: "ready", effectiveStatus: "ready", contentAvailable: true, version: 1,
          planId: plan!.id, planVersionId: plan!.currentVersion.id, planContentHash: plan!.currentVersion.contentHash,
          query: plan!.objective, policyVersion: "research-context-evidence-v1", tokenizerVersion: "deterministic-mixed-v1",
          maxTokens: 16_000, usedTokens: 640, candidateCount: 3, selectedCount: 2,
          eligibleSourceCount: 1, selectedSourceCount: 1, packetHash: PACKET_HASH,
          completedAt: now, createdAt: now
        },
        items: [
          { ordinal: 0, itemKind: "chunk", decision: "selected", reason: "selected_direct", estimatedTokens: 360, sourceTitle: "核心论文", level: null, itemHash: "1".repeat(64), contentAvailable: true, excerpt: "World Action Model 将世界预测与动作规划联合建模。" },
          { ordinal: 1, itemKind: "summary", decision: "selected", reason: "selected_ancestor", estimatedTokens: 280, sourceTitle: "核心论文", level: "document", itemHash: "2".repeat(64), contentAvailable: true, excerpt: "文档级摘要证据。" },
          { ordinal: 2, itemKind: "chunk", decision: "rejected", reason: "rejected_budget", estimatedTokens: 900, sourceTitle: "补充论文", level: null, itemHash: "3".repeat(64), contentAvailable: false, excerpt: null }
        ]
      };
      if (procedure === "researchPlans.startRun") {
        lastStartRunInput = input;
        const node = (key: string, title: string, ordinal: number, dependencyKeys: string[], status: NodeStatus): NodeMock => ({
          id: `${ordinal + 1}`.repeat(8), key, title, kind: key, status, ordinal, dependencyKeys,
          attempt: status === "running" ? 1 : 0, maxAttempts: 3, maxTokens: 3_000,
          usedInputTokens: 0, usedOutputTokens: 0, maxWallTimeMs: 240_000, activeWallTimeMs: 0,
          outputHash: null, version: 1, waitingReason: null, approvalContext: null, errorCategory: null, errorSummary: null
        });
        run = {
          ...baseRun("running"),
          maxSteps: 2,
          researchContext: { projectId: 10, manuscriptId: 20, inputRevisionId: 30, outputProposalId: null, planId: 1, planVersionId: 2, sourceSnapshotIds: [] },
          planNodes: [
            node("retrieve", "检索与冻结证据", 0, [], "running"),
            node("draft", "研究文本起草", 1, ["retrieve"], "pending")
          ]
        };
        if (options.humanGate) {
          const draft = run.planNodes[1]!;
          run = {
            ...run,
            status: "waiting_for_user",
            phase: "approval",
            currentStep: 1,
            planNodes: [
              { ...run.planNodes[0]!, status: "succeeded", attempt: 1, outputHash: "c".repeat(64) },
              {
                ...draft,
                status: "waiting_for_user",
                version: 2,
                waitingReason: "node_approval",
                approvalContext: {
                  upstreamTitle: "检索与冻结证据",
                  upstreamOutputHash: "c".repeat(64),
                  approvalHash: "d".repeat(64),
                  preview: "这是供用户核对的受限研究草稿预览。"
                }
              }
            ]
          };
        }
        return { run, created: true };
      }
      if (procedure === "agentRuns.list") return { items: run ? [run] : [] };
      if (procedure === "agentRuns.start") {
        genericStartCount += 1;
        run = baseRun("running");
        return { run, created: true };
      }
      if (procedure === "agentRuns.status") {
        statusReads += 1;
        if (run && options.completeAutomatically && statusReads >= 2 && run.status === "running") {
          run = {
            ...baseRun("completed"),
            maxSteps: run.maxSteps,
            currentStep: run.maxSteps,
            researchContext: run.researchContext,
            planNodes: run.planNodes.map((node) => ({ ...node, status: "succeeded", attempt: Math.max(1, node.attempt), activeWallTimeMs: 12, outputHash: "c".repeat(64) }))
          };
          events.push(
            { id: 3, type: "replace", payload: { text: run.answer }, createdAt: now },
            { id: 4, type: "done", payload: { status: "completed", terminationReason: "completed" }, createdAt: now }
          );
        }
        return { run };
      }
      if (procedure === "agentRuns.events") {
        const afterId = Number(input.afterId ?? 0);
        const items = events.filter((event) => event.id > afterId);
        return { items, cursor: items.at(-1)?.id ?? afterId, terminal: Boolean(run && ["completed", "failed", "cancelled"].includes(run.status)) };
      }
      if (procedure === "agentRuns.cancel") {
        run = { ...baseRun("cancelled"), currentStep: run?.currentStep ?? 1, toolCallCount: run?.toolCallCount ?? 1 };
        events.push(
          { id: 3, type: "status", payload: { stage: "任务已取消" }, createdAt: now },
          { id: 4, type: "done", payload: { status: "cancelled", terminationReason: "cancelled" }, createdAt: now }
        );
        return { run, cancelled: true };
      }
      if (procedure === "agentRuns.decideNode") {
        if (input.decision === "reject") {
          run = {
            ...run!, status: "cancelled", phase: "cancelled", terminationReason: "cancelled",
            errorCategory: "user_rejected", answer: null, completedAt: now,
            planNodes: run!.planNodes.map((node) => node.status === "waiting_for_user"
              ? { ...node, status: "cancelled", waitingReason: null, approvalContext: null }
              : node)
          };
        } else {
          run = {
            ...run!, status: "running", phase: "plan_ready", version: run!.version + 1,
            planNodes: run!.planNodes.map((node) => node.status === "waiting_for_user"
              ? { ...node, status: "ready", version: node.version + 1, waitingReason: null, approvalContext: null }
              : node)
          };
          statusReads = 0;
        }
        return { run, command: { id: "55555555-5555-4555-8555-555555555555", decision: input.decision, status: "applied", idempotent: false } };
      }
      return null;
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });
  return { getLastStartRunInput: () => lastStartRunInput, getGenericStartCount: () => genericStartCount };
}

test("论文版本加载完成前 fail-closed，不得静默降级成通用 Agent run", async ({ page }) => {
  const apiMock = await installAgentApi(page, { completeAutomatically: false, withPlanWorkflow: true, delayManuscriptById: true });
  await page.goto("/agent");
  await page.getByLabel("论文项目").selectOption("10");
  await page.getByLabel("文稿").selectOption("20");
  await page.getByLabel("任务目标").fill("创建绑定精确论文版本的研究计划");

  const pending = page.getByRole("button", { name: "正在读取论文版本…" });
  await expect(pending).toBeDisabled();
  await expect(page.getByText(/将固定输入 revision/)).toBeVisible();
  const createPlan = page.getByRole("button", { name: "生成可审阅计划" });
  await expect(createPlan).toBeEnabled();
  await createPlan.click();
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v1");
  expect(apiMock.getGenericStartCount()).toBe(0);
});

test("持久化 Agent 任务可建立、游标追踪、完成并在刷新后恢复", async ({ page }) => {
  await installAgentApi(page, { completeAutomatically: true });
  await page.goto("/agent");

  await expect(page.getByRole("heading", { name: "智能任务工作台" })).toBeVisible();
  await page.getByLabel("任务目标").fill("推荐工学领域期刊并给出平台证据");
  await page.getByLabel("限定学科（可选）").selectOption("工学");
  await page.getByRole("button", { name: "开始智能任务" }).click();

  await expect(page.getByRole("heading", { name: "已完成" })).toBeVisible({ timeout: 6_000 });
  await expect(page.getByLabel("任务事件")).toContainText("正在执行只读工具：journals");
  await expect(page.getByLabel("任务事件")).toContainText("任务结束：completed");
  await expect(page.getByLabel("任务结果")).toContainText("《测试学报》来自平台只读期刊库");

  await page.reload();
  await expect(page.getByRole("heading", { name: "已完成" })).toBeVisible();
  await expect(page.getByLabel("任务结果")).toContainText("《测试学报》来自平台只读期刊库");
});

test("执行中的 Agent 任务可以取消且终态不再显示取消按钮", async ({ page }) => {
  await installAgentApi(page, { completeAutomatically: false });
  await page.goto("/agent");
  await page.getByLabel("任务目标").fill("查找近期学术活动");
  await page.getByRole("button", { name: "开始智能任务" }).click();

  await expect(page.getByRole("heading", { name: "执行中" })).toBeVisible();
  await page.getByRole("button", { name: "取消任务" }).click();
  await page.getByRole("alertdialog", { name: "取消科研 Agent 任务" })
    .getByRole("button", { name: "确认取消" }).click();
  await expect(page.getByRole("heading", { name: "已取消" })).toBeVisible();
  await expect(page.getByRole("button", { name: "取消任务" })).toHaveCount(0);
  await expect(page.getByText("cancelled", { exact: true })).toBeVisible();
});

test("绑定论文的任务先生成不可变计划版本，批准精确版本后才启动", async ({ page }) => {
  await installAgentApi(page, { completeAutomatically: true, withPlanWorkflow: true });
  await page.goto("/agent");

  await expect(page.getByLabel("论文项目")).toHaveValue("10");
  await expect(page.getByLabel("文稿")).toHaveValue("20");
  await page.getByLabel("任务目标").fill("调研 World Action Model 的技术演进");
  await page.getByRole("button", { name: "生成可审阅计划" }).click();
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v1");
  await expect(page.getByLabel("研究计划审批")).toContainText("计划来源：模型 JSON Planner");
  await expect(page.getByLabel("研究计划审批")).toContainText("sha256:aaaaaaaaaaaaaaaa…");
  await expect(page.getByLabel("研究计划审批")).toContainText("检索与冻结证据");

  await page.getByLabel("任务目标").fill("按时间线调研 World Action Model，并补充局限性");
  await page.getByLabel("修订说明").fill("补充时间线和局限性");
  await page.getByRole("button", { name: "生成新计划版本" }).click();
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v2");
  await expect(page.getByLabel("研究计划审批")).toContainText("计划来源：确定性 Planner");
  await expect(page.getByLabel("研究计划审批")).toContainText("sha256:bbbbbbbbbbbbbbbb…");

  await page.getByRole("button", { name: "批准并锁定 v2" }).click();
  await expect(page.getByLabel("研究计划审批")).toContainText("已批准");
  await page.getByRole("button", { name: "按 v2 启动" }).click();
  await expect(page.getByRole("heading", { name: "已完成" })).toBeVisible({ timeout: 6_000 });
  await expect(page.getByLabel("计划节点执行")).toContainText("检索与冻结证据");
  await expect(page.getByLabel("计划节点执行")).toContainText("研究文本起草");
  await expect(page.getByLabel("计划节点执行").getByText("已完成")).toHaveCount(2);
});

test("mock UI 为精确计划构建可解释上下文包并把 ID 与哈希传给启动接口", async ({ page }) => {
  const mocked = await installAgentApi(page, { completeAutomatically: false, withPlanWorkflow: true, contextPacket: true });
  await page.goto("/agent");

  await page.getByLabel("任务目标").fill("调研 World Action Model 的技术演进");
  await page.getByRole("button", { name: "生成可审阅计划" }).click();
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v1");
  await page.getByRole("button", { name: "批准并锁定 v1" }).click();

  const packetPanel = page.getByLabel("研究上下文包");
  await expect(packetPanel.getByText("核心文献集")).toBeVisible();
  await packetPanel.getByRole("button", { name: "构建并冻结上下文包" }).click();
  await expect(packetPanel).toContainText("Token：640 / 16,000");
  await expect(packetPanel).toContainText("来源覆盖：1 / 1");
  await expect(packetPanel).toContainText("选中：直接检索证据");
  await expect(packetPanel).toContainText("淘汰：超出 token 预算");
  await expect(packetPanel.getByText(/packet sha256:eeeeeeeeeeeeeeee/)).toBeVisible();

  await page.getByRole("button", { name: "按 v1 + 上下文包启动" }).click();
  await expect.poll(() => mocked.getLastStartRunInput()).toMatchObject({
    contextPacketId: PACKET_ID,
    contextPacketHash: PACKET_HASH
  });
});

test("持久人工门刷新后仍可批准并继续执行", async ({ page }) => {
  await installAgentApi(page, { completeAutomatically: true, withPlanWorkflow: true, humanGate: true });
  await page.goto("/agent");
  await page.getByLabel("任务目标").fill("生成需要人工确认的研究文本");
  await page.getByRole("button", { name: "生成可审阅计划" }).click();
  await page.getByRole("button", { name: "批准并锁定 v1" }).click();
  await page.getByRole("button", { name: "按 v1 启动" }).click();
  await expect(page.getByRole("heading", { name: "等待你确认" })).toBeVisible();
  await expect(page.getByLabel("节点人工确认")).toContainText("受限研究草稿预览");
  await page.reload();
  await expect(page.getByRole("heading", { name: "等待你确认" })).toBeVisible();
  await page.getByRole("button", { name: "批准并继续复核" }).click();
  await expect(page.getByRole("heading", { name: "已完成" })).toBeVisible({ timeout: 6_000 });
});

test("人工拒绝节点后任务持久取消且不显示结果", async ({ page }) => {
  await installAgentApi(page, { completeAutomatically: true, withPlanWorkflow: true, humanGate: true });
  await page.goto("/agent");
  await page.getByLabel("任务目标").fill("生成会被拒绝的研究文本");
  await page.getByRole("button", { name: "生成可审阅计划" }).click();
  await page.getByRole("button", { name: "批准并锁定 v1" }).click();
  await page.getByRole("button", { name: "按 v1 启动" }).click();
  await page.getByLabel("拒绝理由（拒绝时必填）").fill("证据不足");
  await page.getByRole("button", { name: "拒绝并终止任务" }).click();
  await page.getByRole("alertdialog", { name: "拒绝节点并终止本轮任务" })
    .getByRole("button", { name: "确认拒绝并终止" }).click();
  await expect(page.getByRole("heading", { name: "已取消" })).toBeVisible();
  await expect(page.getByLabel("任务结果")).toHaveCount(0);
});
