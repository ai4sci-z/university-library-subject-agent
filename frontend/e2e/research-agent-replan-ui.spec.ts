import { expect, test, type Page, type Route } from "@playwright/test";

const RUN_ID = "81111111-1111-4111-8111-111111111111";
const RETRIEVE_ID = "82222222-2222-4222-8222-222222222222";
const DRAFT_ID = "83333333-3333-4333-8333-333333333333";
const REVIEW_ID = "84444444-4444-4444-8444-444444444444";
const REPLAN_ID = "85555555-5555-4555-8555-555555555555";
const BASE_HASH = "a".repeat(64);
const CANDIDATE_HASH = "b".repeat(64);
const PREVIEW_HASH = "c".repeat(64);
const RETRIEVE_OUTPUT = "d".repeat(64);
const now = "2026-08-11T09:00:00.000Z";

function inputAt(route: Route, index: number): Record<string, unknown> {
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
}

function mockNode(input: {
  id: string; key: string; title: string; status: string; ordinal: number; dependencyKeys: string[];
  outputHash?: string | null; attempt?: number; version?: number; reused?: boolean;
}) {
  return {
    kind: input.key, attempt: input.attempt ?? 1, maxAttempts: 3, maxTokens: 3_000,
    usedInputTokens: 100, usedOutputTokens: 80, maxWallTimeMs: 240_000, activeWallTimeMs: 20,
    outputHash: input.outputHash ?? null, version: input.version ?? 2, waitingReason: null,
    approvalContext: null, errorCategory: null, errorSummary: null, reused: input.reused ?? false,
    ...input
  };
}

function pausedRun() {
  return {
    id: RUN_ID, sessionId: "agent-900201", status: "paused", phase: "paused", currentStep: 2, maxSteps: 3,
    toolCallCount: 1, maxToolCalls: 8, version: 7, terminationReason: null, errorCategory: null, answer: null,
    lastEventId: 0, createdAt: now, updatedAt: now, startedAt: now, completedAt: null,
    researchContext: {
      projectId: 11, manuscriptId: 21, inputRevisionId: 31, outputProposalId: null,
      planId: 41, planVersionId: 51, sourceSnapshotIds: [], contextPacketBound: false, contextPacketHash: null
    },
    planNodes: [
      mockNode({ id: RETRIEVE_ID, key: "retrieve", title: "冻结证据", status: "succeeded", ordinal: 0, dependencyKeys: [], outputHash: RETRIEVE_OUTPUT }),
      mockNode({ id: DRAFT_ID, key: "draft", title: "形成草稿", status: "succeeded", ordinal: 1, dependencyKeys: ["retrieve"], outputHash: "e".repeat(64) }),
      mockNode({ id: REVIEW_ID, key: "review", title: "一致性复核", status: "waiting_for_user", ordinal: 2, dependencyKeys: ["draft"] })
    ]
  };
}

function proposedReplan() {
  return {
    id: REPLAN_ID, status: "proposed", version: 1, constraintHash: "f".repeat(64), previewHash: PREVIEW_HASH,
    basePlanVersion: { id: "86666666-6666-4666-8666-666666666666", hash: BASE_HASH },
    candidatePlanVersion: { id: "87777777-7777-4777-8777-777777777777", hash: CANDIDATE_HASH },
    contextPacketInherited: false,
    nodes: [
      { nodeId: RETRIEVE_ID, nodeKey: "retrieve", title: "冻结证据", action: "reuse", direct: false },
      { nodeId: DRAFT_ID, nodeKey: "draft", title: "形成草稿", action: "rerun", direct: true },
      { nodeId: REVIEW_ID, nodeKey: "review", title: "一致性复核", action: "rerun", direct: false }
    ],
    createdAt: now, decidedAt: null
  };
}

async function installReplanApi(page: Page) {
  let run = pausedRun();
  let replan: ReturnType<typeof proposedReplan> | null = null;
  let viewer = false;
  const proposeInputs: Record<string, unknown>[] = [];
  const decideInputs: Record<string, unknown>[] = [];
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900201", name: "重规划测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "agent-replan-ui-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = procedures.map((procedure, index) => {
      const input = inputAt(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900201, name: "重规划测试用户", role: "user" };
      if (procedure === "researchProjects.list") return { items: [{ id: 11, title: "动态计划项目", role: viewer ? "viewer" : "owner" }] };
      if (procedure === "researchManuscripts.list") return { items: [{ id: 21, title: "动态计划文稿", version: 1, currentRevisionId: 31 }] };
      if (procedure === "researchManuscripts.byId") return { id: 21, version: 1, currentRevision: { id: 31 } };
      if (procedure === "researchManuscripts.revisionById") return { sections: [] };
      if (procedure === "researchPlans.list") return { items: [] };
      if (procedure === "agentRuns.list") return { items: [run] };
      if (procedure === "agentRuns.status") return { run };
      if (procedure === "agentRuns.events") return { items: [], cursor: 0, terminal: false };
      if (procedure === "agentRuns.replans") return { items: replan ? [replan] : [] };
      if (procedure === "agentRuns.proposeReplan") {
        proposeInputs.push(input);
        replan = proposedReplan();
        return { replan };
      }
      if (procedure === "agentRuns.decideReplan") {
        decideInputs.push(input);
        const decision = input.decision === "reject" ? "rejected" : "approved";
        replan = { ...proposedReplan(), status: decision, version: 2, decidedAt: now };
        if (decision === "approved") {
          run = {
            ...run, version: 8, researchContext: { ...run.researchContext, planVersionId: 52 },
            planNodes: [
              mockNode({ id: "88888888-8888-4888-8888-888888888888", key: "retrieve", title: "冻结证据", status: "succeeded", ordinal: 0, dependencyKeys: [], outputHash: RETRIEVE_OUTPUT, reused: true }),
              mockNode({ id: "89999999-9999-4999-8999-999999999999", key: "draft", title: "形成草稿", status: "ready", ordinal: 1, dependencyKeys: ["retrieve"], outputHash: null, attempt: 0, version: 1 }),
              mockNode({ id: "8aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", key: "review", title: "一致性复核", status: "pending", ordinal: 2, dependencyKeys: ["draft"], outputHash: null, attempt: 0, version: 1 })
            ]
          };
        }
        return { replan, command: { id: "8bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", type: "replan", status: "applied", idempotent: false } };
      }
      return null;
    });
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });
  return { proposeInputs, decideInputs, downgrade() { viewer = true; } };
}

test.describe.configure({ mode: "serial", retries: 0 });

test("暂停任务可预览并批准局部重规划，刷新持久且降权后只读", async ({ page }) => {
  const backend = await installReplanApi(page);
  const constraint = "草稿必须显式保留相互冲突的证据";
  await page.goto("/agent");
  const current = page.getByLabel("当前任务");
  const panel = current.getByRole("region", { name: "运行中计划约束" });
  await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
  await panel.getByLabel("约束目标节点").selectOption(DRAFT_ID);
  await panel.getByLabel("追加约束（最多 500 字）").fill(constraint);
  await panel.getByRole("button", { name: "生成影响预览" }).click();
  const preview = panel.getByRole("listitem", { name: `影响预览 ${REPLAN_ID}` });
  await expect(preview).toBeVisible();

  expect(backend.proposeInputs).toHaveLength(1);
  expect(backend.proposeInputs[0]).toMatchObject({
    id: RUN_ID, nodeId: DRAFT_ID, expectedRunVersion: 7, expectedNodeVersion: 2, constraint
  });
  expect(Object.keys(backend.proposeInputs[0]!).sort()).toEqual([
    "constraint", "expectedNodeVersion", "expectedRunVersion", "id", "nodeId", "requestKey"
  ]);
  await expect(preview).toContainText(`base sha256:${BASE_HASH}`);
  await expect(preview).toContainText(`candidate sha256:${CANDIDATE_HASH}`);
  await expect(preview).toContainText("冻结证据 retrieve复用");
  await expect(preview).toContainText("形成草稿 draft重跑 · 直接变化");
  await expect(preview).toContainText("一致性复核 review重跑 · 下游影响");
  await expect(panel.getByText(constraint, { exact: true })).toHaveCount(0);

  await preview.getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("影响范围核对无误");
  await preview.getByRole("button", { name: "批准影响范围" }).click();
  const dialog = page.getByRole("alertdialog", { name: "批准计划影响范围" });
  await expect(dialog).toContainText("任务仍保持暂停");
  await dialog.getByRole("button", { name: "确认批准并切换" }).click();
  await expect(preview).toContainText("已批准并切换");

  expect(backend.decideInputs[0]).toMatchObject({
    id: RUN_ID, replanId: REPLAN_ID, decision: "approve", expectedRunVersion: 7,
    expectedReplanVersion: 1, previewHash: PREVIEW_HASH, reason: "影响范围核对无误"
  });
  await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
  await expect(current.getByRole("button", { name: "恢复任务" })).toBeVisible();
  const execution = current.getByRole("region", { name: "计划节点执行" });
  await expect(execution.getByRole("listitem").filter({ hasText: "冻结证据" })).toContainText(`输出 ${RETRIEVE_OUTPUT.slice(0, 12)}`);
  await expect(execution.getByRole("listitem").filter({ hasText: "冻结证据" }).getByLabel("复用已确认输出")).toBeVisible();
  await expect(execution.getByRole("listitem").filter({ hasText: "形成草稿" })).toContainText("可执行");
  await expect(execution.getByRole("listitem").filter({ hasText: "形成草稿" })).toContainText("尝试 0/3");

  await page.reload();
  await expect(panel).toContainText("已批准并切换");
  await expect(panel.getByText(constraint, { exact: true })).toHaveCount(0);

  backend.downgrade();
  await page.getByRole("button", { name: "刷新" }).click();
  await expect(panel).toContainText("当前项目角色仅可查看既有影响预览");
  await expect(panel.getByRole("button", { name: "生成影响预览" })).toHaveCount(0);
  await expect(panel).toContainText("已批准并切换");
});

test("拒绝影响预览必须填写理由并经过二次确认，原计划保持暂停", async ({ page }) => {
  const backend = await installReplanApi(page);
  await page.goto("/agent");
  const current = page.getByLabel("当前任务");
  const panel = current.getByRole("region", { name: "运行中计划约束" });
  await panel.getByLabel("约束目标节点").selectOption(DRAFT_ID);
  await panel.getByLabel("追加约束（最多 500 字）").fill("暂不合并证据分歧");
  await panel.getByRole("button", { name: "生成影响预览" }).click();
  const preview = panel.getByRole("listitem", { name: `影响预览 ${REPLAN_ID}` });
  await expect(preview).toBeVisible();
  const reject = preview.getByRole("button", { name: "拒绝本次修订" });
  await expect(reject).toBeDisabled();
  await preview.getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("影响范围需要重新讨论");
  await reject.click();
  const dialog = page.getByRole("alertdialog", { name: "拒绝计划修订" });
  await expect(dialog).toContainText("影响范围需要重新讨论");
  await dialog.getByRole("button", { name: "确认拒绝" }).click();
  await expect(preview).toContainText("已拒绝");
  expect(backend.decideInputs[0]).toMatchObject({
    id: RUN_ID, replanId: REPLAN_ID, decision: "reject", expectedRunVersion: 7,
    expectedReplanVersion: 1, previewHash: PREVIEW_HASH, reason: "影响范围需要重新讨论"
  });
  await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
  await expect(current.getByRole("region", { name: "计划节点执行" })
    .getByRole("listitem").filter({ hasText: "形成草稿" })).toContainText("已完成");
});
