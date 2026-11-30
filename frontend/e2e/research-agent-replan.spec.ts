import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const BASE = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const API_ORIGIN = (process.env.E2E_API_ORIGIN
  ?? (/^https?:\/\/(?:127\.0\.0\.1|localhost):5173$/u.test(BASE) ? "http://127.0.0.1:8787" : BASE)
).replace(/\/$/, "");
const USERNAME = process.env.PUBLIC_USER_USERNAME ?? "121212";
const PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "121212";

async function authToken(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token")
    ?? window.sessionStorage.getItem("library-subject-agent-token") ?? "");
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

type NodeView = {
  id: string; key: string; kind: string; title: string; status: string; version: number; attempt: number;
  outputHash: string | null; reused?: boolean;
};
type RunView = {
  id: string; status: string; version: number;
  researchContext: { planVersionId: number | null } | null;
  planNodes: NodeView[];
};

test.describe.configure({ mode: "serial", retries: 0 });

test("真实暂停科研 run 追加约束后只重跑 draft 与 review，复用上游并保持显式恢复", async ({ page }) => {
  test.setTimeout(300_000);
  await loginWithCachedSession(page, { baseURL: BASE, username: USERNAME, password: PASSWORD, role: "user" });
  const token = await authToken(page);
  const marker = `动态约束闭环-${Date.now()}`;
  let project: { id: number; version: number } | undefined;

  try {
    project = await mutate(page, token, "researchProjects.create", { title: marker });
    const manuscript = await mutate<{ id: number; version: number; revisionId: number }>(page, token,
      "researchManuscripts.create", { projectId: project.id, title: `${marker}-文稿`, firstHeading: "研究现状" });
    const draftPlan = await mutate<{
      plan: { id: string; currentVersion: { id: string; contentHash: string } };
    }>(page, token, "researchPlans.create", {
      projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.revisionId, requestKey: randomUUID(), title: `${marker}-计划`,
      objective: "形成一段保留证据分歧且经过人工复核的研究现状", constraints: [], sourceRequirements: []
    });
    const approved = await mutate<typeof draftPlan>(page, token, "researchPlans.decide", {
      projectId: project.id, planId: draftPlan.plan.id, planVersionId: draftPlan.plan.currentVersion.id,
      contentHash: draftPlan.plan.currentVersion.contentHash, decision: "approve", decisionKey: randomUUID(),
      reason: "真实动态约束浏览器验收"
    });
    const started = await mutate<{ run: { id: string } }>(page, token, "researchPlans.startRun", {
      projectId: project.id, planId: approved.plan.id, planVersionId: approved.plan.currentVersion.id,
      contentHash: approved.plan.currentVersion.contentHash, requestKey: randomUUID(),
      sessionId: `replan-e2e-${Date.now()}`, sourceSnapshotIds: []
    });

    await page.goto(`${BASE}/agent`);
    const current = page.getByLabel("当前任务");
    await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 70_000 });
    const before = (await query<{ run: RunView }>(page, token, "agentRuns.status", { id: started.run.id })).run;
    const draftBefore = before.planNodes.find((node) => node.kind === "draft");
    const reviewBefore = before.planNodes.find((node) => node.kind === "review");
    const reusableBefore = before.planNodes.filter((node) => node.id !== draftBefore?.id && node.id !== reviewBefore?.id && node.status === "succeeded");
    expect(draftBefore?.status).toBe("succeeded");
    expect(reviewBefore?.status).toBe("waiting_for_user");
    expect(reusableBefore.length).toBeGreaterThan(0);
    expect(reusableBefore.every((node) => Boolean(node.outputHash))).toBe(true);

    await current.getByRole("button", { name: "暂停任务" }).click();
    await page.getByRole("alertdialog", { name: "暂停科研 Agent 任务" })
      .getByRole("button", { name: "确认暂停" }).click();
    await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible({ timeout: 20_000 });

    const panel = current.getByRole("region", { name: "运行中计划约束" });
    await panel.getByLabel("约束目标节点").selectOption(draftBefore!.id);
    const constraint = "草稿必须显式保留相互冲突的证据，不得合并成单一结论";
    await panel.getByLabel("追加约束（最多 500 字）").fill(constraint);
    await panel.getByRole("button", { name: "生成影响预览" }).click();
    const preview = panel.getByRole("list", { name: "计划影响预览列表" }).getByRole("listitem", { name: /影响预览/ }).first();
    await expect(preview).toContainText("base sha256:", { timeout: 20_000 });
    await expect(preview).toContainText("candidate sha256:");
    const impactList = preview.getByRole("list", { name: "节点影响分类" });
    await expect(impactList.getByRole("listitem").filter({ hasText: draftBefore!.key })).toContainText("重跑 · 直接变化");
    await expect(impactList.getByRole("listitem").filter({ hasText: reviewBefore!.key })).toContainText("重跑 · 下游影响");
    for (const reusable of reusableBefore) {
      await expect(impactList.getByRole("listitem").filter({ hasText: reusable.key })).toContainText("复用");
    }
    await expect(panel.getByText(constraint, { exact: true })).toHaveCount(0);

    await preview.getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("已核对复用与重跑范围");
    await preview.getByRole("button", { name: "批准影响范围" }).click();
    await page.getByRole("alertdialog", { name: "批准计划影响范围" })
      .getByRole("button", { name: "确认批准并切换" }).click();
    await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(panel).toContainText("已批准并切换", { timeout: 20_000 });

    const afterApply = (await query<{ run: RunView }>(page, token, "agentRuns.status", { id: started.run.id })).run;
    expect(afterApply.status).toBe("paused");
    expect(afterApply.researchContext?.planVersionId).not.toBe(before.researchContext?.planVersionId);
    for (const oldNode of reusableBefore) {
      const reused = afterApply.planNodes.find((node) => node.key === oldNode.key);
      expect(reused?.outputHash).toBe(oldNode.outputHash);
      expect(reused?.reused).toBe(true);
      expect(reused?.attempt).toBe(oldNode.attempt);
    }
    const draftAfterApply = afterApply.planNodes.find((node) => node.kind === "draft");
    const reviewAfterApply = afterApply.planNodes.find((node) => node.kind === "review");
    expect(draftAfterApply?.outputHash).toBeNull();
    expect(draftAfterApply?.attempt).toBe(draftBefore?.attempt);
    expect(reviewAfterApply?.outputHash).toBeNull();
    expect(reviewAfterApply?.attempt).toBe(reviewBefore?.attempt);

    await page.reload();
    await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
    await expect(current.getByRole("region", { name: "运行中计划约束" })).toContainText("已批准并切换");
    await current.getByRole("button", { name: "恢复任务" }).click();
    await page.getByRole("alertdialog", { name: "恢复科研 Agent 任务" })
      .getByRole("button", { name: "确认恢复" }).click();
    await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 40_000 });
    await current.getByRole("button", { name: "批准并继续复核" }).click();
    await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 40_000 });

    const completed = (await query<{ run: RunView }>(page, token, "agentRuns.status", { id: started.run.id })).run;
    expect(completed.planNodes.find((node) => node.kind === "draft")?.attempt).toBeGreaterThan(0);
    expect(completed.planNodes.find((node) => node.kind === "review")?.attempt).toBeGreaterThan(0);
    for (const oldNode of reusableBefore) {
      expect(completed.planNodes.find((node) => node.key === oldNode.key)?.outputHash).toBe(oldNode.outputHash);
    }
  } finally {
    if (project) {
      await mutate(page, token, "researchProjects.archive", { projectId: project.id, version: project.version });
    }
  }
});
