import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const BASE = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const API_ORIGIN = (process.env.E2E_API_ORIGIN
  ?? (/^https?:\/\/(?:127\.0\.0\.1|localhost):5173$/u.test(BASE) ? "http://127.0.0.1:8787" : BASE)
).replace(/\/$/, "");
const OWNER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "121212";
const OWNER_PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const COLLABORATOR_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "admin";
const COLLABORATOR_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "121212";

async function authToken(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token") ?? "");
}

async function mutate<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.post(`${API_ORIGIN}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }, data: input
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function query<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(
    `${API_ORIGIN}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token } }
  );
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

type RunView = {
  status: string; version: number; errorCategory: string | null;
  planNodes: Array<{ id: string; title: string; status: string; version: number; outputHash: string | null }>;
};

test.describe.configure({ mode: "serial", retries: 0 });

test("真实科研 run 可暂停、刷新、恢复、拒绝后从节点重跑，撤权后控件消失", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  await loginWithCachedSession(ownerPage, {
    baseURL: BASE, username: OWNER_USERNAME, password: OWNER_PASSWORD, role: "user"
  });
  await loginWithCachedSession(page, {
    baseURL: BASE, username: COLLABORATOR_USERNAME, password: COLLABORATOR_PASSWORD, role: "admin"
  });
  const ownerToken = await authToken(ownerPage);
  const collaboratorToken = await authToken(page);
  const marker = `Agent控制闭环-${Date.now()}`;
  let project: { id: number; version: number } | undefined;
  let memberId: number | undefined;

  try {
    project = await mutate(ownerPage, ownerToken, "researchProjects.create", { title: marker });
    const member = await mutate<{ id: number }>(ownerPage, ownerToken, "researchProjects.members.add", {
      projectId: project.id, username: COLLABORATOR_USERNAME, role: "editor"
    });
    memberId = member.id;
    const manuscript = await mutate<{ id: number; version: number; revisionId: number }>(ownerPage, ownerToken,
      "researchManuscripts.create", { projectId: project.id, title: `${marker}-文稿`, firstHeading: "引言" });
    const draft = await mutate<{ plan: { id: string; currentVersion: { id: string; contentHash: string } } }>(
      page, collaboratorToken, "researchPlans.create", {
        projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: manuscript.version,
        inputRevisionId: manuscript.revisionId, requestKey: randomUUID(), title: `${marker}-计划`,
        objective: "生成必须经过人工节点确认的研究目的文本", constraints: [], sourceRequirements: []
      }
    );
    const approved = await mutate<typeof draft>(page, collaboratorToken, "researchPlans.decide", {
      projectId: project.id, planId: draft.plan.id, planVersionId: draft.plan.currentVersion.id,
      contentHash: draft.plan.currentVersion.contentHash, decision: "approve", decisionKey: randomUUID(),
      reason: "真实控制面浏览器验收"
    });
    const started = await mutate<{ run: { id: string } }>(page, collaboratorToken, "researchPlans.startRun", {
      projectId: project.id, planId: approved.plan.id, planVersionId: approved.plan.currentVersion.id,
      contentHash: approved.plan.currentVersion.contentHash, requestKey: randomUUID(),
      sessionId: `control-e2e-${Date.now()}`, sourceSnapshotIds: []
    });

    await page.goto(`${BASE}/agent`);
    const current = page.getByLabel("当前任务");
    const planExecution = current.getByLabel("计划节点执行");
    await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 60_000 });
    const gate = current.getByLabel("节点人工确认");
    const gateNode = gate.locator("xpath=ancestor::li");
    const targetTitle = (await gateNode.locator("b").first().textContent())?.replace(/^\d+\.\s*/, "").trim() ?? "";
    expect(targetTitle).not.toBe("");
    const upstreamNode = planExecution.getByRole("listitem").filter({ has: page.locator("code[title]") }).first();
    const upstreamTitle = (await upstreamNode.locator("b").first().textContent())?.replace(/^\d+\.\s*/, "").trim() ?? "";
    const upstreamOutput = await upstreamNode.locator("code").first().textContent();
    expect(upstreamOutput).toMatch(/^输出 /);

    await current.getByLabel("暂停或节点重试原因（可选，最多 500 字）").fill("暂停核对冻结证据");
    await current.getByRole("button", { name: "暂停任务" }).click();
    await page.getByRole("alertdialog", { name: "暂停科研 Agent 任务" })
      .getByRole("button", { name: "确认暂停" }).click();
    await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible({ timeout: 15_000 });
    await page.reload();
    await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();

    await current.getByRole("button", { name: "恢复任务" }).click();
    await page.getByRole("alertdialog", { name: "恢复科研 Agent 任务" })
      .getByRole("button", { name: "确认恢复" }).click();
    await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 20_000 });

    await current.getByLabel("拒绝理由（拒绝时必填）").fill("证据仍不足，先终止再从此节点重跑");
    await current.getByRole("button", { name: "拒绝并终止任务" }).click();
    await page.getByRole("alertdialog", { name: "拒绝节点并终止本轮任务" })
      .getByRole("button", { name: "确认拒绝并终止" }).click();
    await expect(current.getByRole("heading", { name: "已取消", exact: true })).toBeVisible({ timeout: 15_000 });
    const cancelled = await query<{ run: RunView }>(page, collaboratorToken, "agentRuns.status", { id: started.run.id });
    const cancelledTarget = cancelled.run.planNodes.find((item) => item.title === targetTitle);
    expect(cancelledTarget?.status).toBe("cancelled");

    const targetAfterCancel = planExecution.getByRole("listitem").filter({ hasText: targetTitle });
    await current.getByLabel("暂停或节点重试原因（可选，最多 500 字）").fill("保留上游证据，只重跑目标与下游");
    await targetAfterCancel.getByRole("button", { name: "从此节点重试" }).click();
    const retryDialog = page.getByRole("alertdialog", { name: "从指定节点重新执行" });
    await expect(retryDialog).toContainText("保留所有已成功上游");
    await retryDialog.getByRole("button", { name: "确认重跑目标与下游" }).click();

    await expect.poll(async () => (await query<{ run: RunView }>(page, collaboratorToken, "agentRuns.status", {
      id: started.run.id
    })).run.status, { timeout: 20_000 }).toMatch(/pending|running|waiting_for_user/);
    const retried = await query<{ run: RunView }>(page, collaboratorToken, "agentRuns.status", { id: started.run.id });
    const upstreamAfter = retried.run.planNodes.find((item) => item.title === upstreamTitle);
    const targetAfter = retried.run.planNodes.find((item) => item.title === targetTitle);
    expect(upstreamAfter?.outputHash).toBe(cancelled.run.planNodes.find((item) => item.title === upstreamTitle)?.outputHash);
    expect(targetAfter?.version).toBeGreaterThan(cancelledTarget!.version);
    expect(targetAfter?.status).not.toBe("cancelled");
    const targetOrdinal = retried.run.planNodes.findIndex((item) => item.title === targetTitle);
    expect(retried.run.planNodes.slice(targetOrdinal + 1).every((item) => item.status !== "cancelled")).toBe(true);
    await page.reload();
    await expect(planExecution.getByRole("listitem").filter({ hasText: upstreamTitle })).toContainText(upstreamOutput!);
    await expect(planExecution.getByRole("listitem").filter({ hasText: targetTitle })).not.toContainText("已取消");

    const downgraded = await mutate<{ cancelledRunCount: number }>(ownerPage, ownerToken,
      "researchProjects.members.updateRole", { projectId: project.id, memberId, role: "viewer" });
    expect(downgraded.cancelledRunCount).toBe(1);
    await page.getByRole("button", { name: "刷新" }).click();
    await expect(current.getByLabel("任务控制")).toHaveCount(0);
    await expect(current.getByRole("button", { name: "从此节点重试" })).toHaveCount(0);
    await expect(current.getByLabel("暂停或节点重试原因（可选，最多 500 字）")).toHaveCount(0);
  } finally {
    if (project) {
      if (memberId) {
        await mutate(ownerPage, ownerToken, "researchProjects.members.remove", { projectId: project.id, memberId });
      }
      await mutate(ownerPage, ownerToken, "researchProjects.archive", { projectId: project.id, version: project.version });
    }
    await ownerContext.close();
  }
});
