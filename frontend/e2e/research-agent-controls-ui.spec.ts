import { expect, test, type Page, type Route } from "@playwright/test";

const RUN_ID = "71111111-1111-4111-8111-111111111111";
const UPSTREAM_ID = "72222222-2222-4222-8222-222222222222";
const TARGET_ID = "73333333-3333-4333-8333-333333333333";
const DOWNSTREAM_ID = "74444444-4444-4444-8444-444444444444";
const UPSTREAM_HASH = "a".repeat(64);
const now = "2026-08-10T08:00:00.000Z";

type NodeStatus = "pending" | "ready" | "running" | "waiting_for_user" | "succeeded" | "failed" | "cancelled" | "superseded";
type MockNode = {
  id: string; key: string; title: string; kind: string; status: NodeStatus; ordinal: number;
  dependencyKeys: string[]; attempt: number; maxAttempts: number; maxTokens: number;
  usedInputTokens: number; usedOutputTokens: number; maxWallTimeMs: number; activeWallTimeMs: number;
  outputHash: string | null; version: number; waitingReason: string | null;
  approvalContext: null; errorCategory: string | null; errorSummary: string | null;
};
type MockRun = {
  id: string; sessionId: string; status: "pending" | "running" | "waiting" | "waiting_for_user" | "paused" | "failed" | "cancelled";
  phase: string; currentStep: number; maxSteps: number; toolCallCount: number; maxToolCalls: number;
  version: number; terminationReason: string | null; errorCategory: string | null; answer: null;
  lastEventId: number; createdAt: string; updatedAt: string; startedAt: string; completedAt: string | null;
  researchContext: {
    projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: null;
    planId: number; planVersionId: number; sourceSnapshotIds: number[];
    contextPacketBound: boolean; contextPacketHash: null;
  };
  planNodes: MockNode[];
};

function inputAt(route: Route, index: number): Record<string, unknown> {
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
}

function node(input: Pick<MockNode, "id" | "key" | "title" | "status" | "ordinal" | "dependencyKeys" | "version"> & Partial<MockNode>): MockNode {
  return {
    kind: input.key, attempt: 1, maxAttempts: 3, maxTokens: 3_000,
    usedInputTokens: 100, usedOutputTokens: 80, maxWallTimeMs: 240_000, activeWallTimeMs: 20,
    outputHash: null, waitingReason: null, approvalContext: null, errorCategory: null, errorSummary: null,
    ...input
  };
}

function runningRun(): MockRun {
  return {
    id: RUN_ID, sessionId: "agent-900101", status: "running", phase: "node:draft",
    currentStep: 1, maxSteps: 3, toolCallCount: 1, maxToolCalls: 8, version: 4,
    terminationReason: null, errorCategory: null, answer: null, lastEventId: 0,
    createdAt: now, updatedAt: now, startedAt: now, completedAt: null,
    researchContext: {
      projectId: 10, manuscriptId: 20, inputRevisionId: 30, outputProposalId: null,
      planId: 40, planVersionId: 50, sourceSnapshotIds: [], contextPacketBound: false, contextPacketHash: null
    },
    planNodes: [
      node({ id: UPSTREAM_ID, key: "retrieve", title: "冻结上游证据", status: "succeeded", ordinal: 0, dependencyKeys: [], version: 2, outputHash: UPSTREAM_HASH }),
      node({ id: TARGET_ID, key: "draft", title: "研究文本起草", status: "running", ordinal: 1, dependencyKeys: ["retrieve"], version: 3 }),
      node({ id: DOWNSTREAM_ID, key: "review", title: "一致性复核", status: "pending", ordinal: 2, dependencyKeys: ["draft"], version: 1 })
    ]
  };
}

async function installControlApi(page: Page) {
  let run = runningRun();
  let failFirstPause = true;
  let downgrade = false;
  const pauseInputs: Record<string, unknown>[] = [];
  const resumeInputs: Record<string, unknown>[] = [];
  const retryInputs: Record<string, unknown>[] = [];

  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900101", name: "控制面测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "agent-control-ui-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    if (procedures.length === 1 && procedures[0] === "agentRuns.pause" && failFirstPause) {
      pauseInputs.push(inputAt(route, 0));
      failFirstPause = false;
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "transient" }) });
      return;
    }
    const data = procedures.map((procedure, index) => {
      const input = inputAt(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900101, name: "控制面测试用户", role: "user" };
      if (procedure === "researchProjects.list") return { items: [{ id: 10, title: "科研控制项目", role: downgrade ? "viewer" : "owner" }] };
      if (procedure === "researchManuscripts.list") return { items: [{ id: 20, title: "控制面文稿", version: 1, currentRevisionId: 30 }] };
      if (procedure === "researchManuscripts.byId") return { id: 20, version: 1, currentRevision: { id: 30 } };
      if (procedure === "researchManuscripts.revisionById") return { sections: [] };
      if (procedure === "researchPlans.list") return { items: [] };
      if (procedure === "agentRuns.list") return { items: [run] };
      if (procedure === "agentRuns.status") return { run };
      if (procedure === "agentRuns.events") return { items: [], cursor: 0, terminal: ["failed", "cancelled"].includes(run.status) };
      if (procedure === "agentRuns.pause") {
        pauseInputs.push(input);
        run = { ...run, status: "paused", phase: "paused", version: run.version + 1 };
        return { run, command: { id: crypto.randomUUID(), type: "pause", status: "applied", idempotent: false } };
      }
      if (procedure === "agentRuns.resume") {
        resumeInputs.push(input);
        run = { ...run, status: "pending", phase: "queued", version: run.version + 1 };
        return { run, command: { id: crypto.randomUUID(), type: "resume", status: "applied", idempotent: false } };
      }
      if (procedure === "agentRuns.retryFromNode") {
        retryInputs.push(input);
        run = {
          ...run, status: "pending", phase: "queued", version: run.version + 1,
          terminationReason: null, errorCategory: null, completedAt: null,
          planNodes: run.planNodes.map((item) => item.id === TARGET_ID
            ? { ...item, status: "ready", version: item.version + 1, outputHash: null, errorCategory: null, errorSummary: null }
            : item.id === DOWNSTREAM_ID
              ? { ...item, status: "pending", version: item.version + 1, outputHash: null, errorCategory: null, errorSummary: null }
              : item)
        };
        return { run, command: { id: crypto.randomUUID(), type: "retry_node", status: "applied", idempotent: false } };
      }
      return null;
    });
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });
  return {
    pauseInputs, resumeInputs, retryInputs,
    setCancelled() {
      run = {
        ...run, status: "cancelled", phase: "cancelled", version: 7,
        terminationReason: "cancelled", errorCategory: "user_rejected", completedAt: now,
        planNodes: run.planNodes.map((item) => item.id === TARGET_ID
          ? { ...item, status: "cancelled", version: 4, errorCategory: "user_rejected", errorSummary: "用户拒绝继续" }
          : item.id === DOWNSTREAM_ID
            ? { ...item, status: "cancelled", version: 2, errorCategory: "upstream_cancelled", errorSummary: "上游已取消" }
            : item)
      };
    },
    downgrade() { downgrade = true; }
  };
}

test.describe.configure({ mode: "serial", retries: 0 });

test("控制命令二次确认、CAS 版本、幂等重试、节点重跑和撤权隐藏均由 UI 明确表达", async ({ page }) => {
  const api = await installControlApi(page);
  await page.goto("/agent");
  const current = page.getByLabel("当前任务");
  await expect(current.getByRole("heading", { name: "执行中", exact: true })).toBeVisible();
  await current.getByLabel("暂停或节点重试原因（可选，最多 500 字）").fill("补充证据后继续");
  await current.getByRole("button", { name: "暂停任务" }).click();
  const pauseDialog = page.getByRole("alertdialog", { name: "暂停科研 Agent 任务" });
  await expect(pauseDialog).toContainText("补充证据后继续");
  await pauseDialog.getByRole("button", { name: "确认暂停" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await pauseDialog.getByRole("button", { name: "确认暂停" }).click();
  await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
  expect(api.pauseInputs).toHaveLength(2);
  expect(api.pauseInputs[0]).toMatchObject({ id: RUN_ID, expectedRunVersion: 4, reason: "补充证据后继续" });
  expect(api.pauseInputs[1]).toMatchObject({ id: RUN_ID, expectedRunVersion: 4, requestKey: api.pauseInputs[0]!.requestKey });

  await page.reload();
  await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
  await current.getByRole("button", { name: "恢复任务" }).click();
  await page.getByRole("alertdialog", { name: "恢复科研 Agent 任务" }).getByRole("button", { name: "确认恢复" }).click();
  await expect(current.getByRole("heading", { name: "排队中", exact: true })).toBeVisible();
  expect(api.resumeInputs[0]).toMatchObject({ id: RUN_ID, expectedRunVersion: 5 });

  api.setCancelled();
  await page.getByRole("button", { name: "刷新" }).click();
  await expect(current.getByRole("heading", { name: "已取消", exact: true })).toBeVisible();
  const upstream = current.getByRole("listitem").filter({ hasText: "冻结上游证据" });
  const target = current.getByRole("listitem").filter({ hasText: "研究文本起草" });
  const downstream = current.getByRole("listitem").filter({ hasText: "一致性复核" });
  await expect(upstream).toContainText(`输出 ${UPSTREAM_HASH.slice(0, 12)}`);
  await expect(target.getByRole("button", { name: "从此节点重试" })).toBeVisible();
  await expect(downstream.getByRole("button", { name: "从此节点重试" })).toHaveCount(0);
  await current.getByLabel("暂停或节点重试原因（可选，最多 500 字）").fill("修正目标节点与下游");
  await target.getByRole("button", { name: "从此节点重试" }).click();
  const retryDialog = page.getByRole("alertdialog", { name: "从指定节点重新执行" });
  await expect(retryDialog).toContainText("保留所有已成功上游");
  await expect(retryDialog).toContainText("目标与全部下游旧输出、审批检查点会失效");
  await retryDialog.getByRole("button", { name: "确认重跑目标与下游" }).click();
  await expect(current.getByRole("heading", { name: "排队中", exact: true })).toBeVisible();
  expect(api.retryInputs[0]).toMatchObject({
    id: RUN_ID, nodeId: TARGET_ID, expectedRunVersion: 7, expectedNodeVersion: 4,
    reason: "修正目标节点与下游"
  });
  await expect(upstream).toContainText(`输出 ${UPSTREAM_HASH.slice(0, 12)}`);
  await expect(target).toContainText("可执行");
  await expect(target).not.toContainText("用户拒绝继续");
  await expect(downstream).toContainText("等待依赖");
  await expect(downstream).not.toContainText("上游已取消");

  api.downgrade();
  await page.getByRole("button", { name: "刷新" }).click();
  await expect(current.getByRole("button", { name: "暂停任务" })).toHaveCount(0);
  await expect(current.getByRole("button", { name: "取消任务" })).toHaveCount(0);
  await expect(current.getByLabel("暂停或节点重试原因（可选，最多 500 字）")).toHaveCount(0);
});
