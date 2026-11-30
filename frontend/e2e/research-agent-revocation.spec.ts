import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const BASE = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const USER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "121212";
const USER_PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "121212";

async function authToken(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token") ?? "");
}

async function mutate<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.post(`${BASE}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token },
    data: input
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function query<T>(page: Page, token: string, procedure: string, input: unknown) {
  const response = await page.request.get(
    `${BASE}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token } }
  );
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  return { response, body, data: body.result?.data };
}

test("真实传输：科研 Agent 只从批准计划启动，成员移除后历史与事件立即不可读", async ({ page, browser }) => {
  test.setTimeout(90_000);
  await loginWithCachedSession(page, { baseURL: BASE, username: USER_USERNAME, password: USER_PASSWORD, role: "user" });
  const collaboratorContext = await browser.newContext();
  const collaboratorPage = await collaboratorContext.newPage();
  await loginWithCachedSession(collaboratorPage, {
    baseURL: BASE, username: ADMIN_USERNAME, password: ADMIN_PASSWORD, role: "admin"
  });
  const ownerToken = await authToken(page);
  const collaboratorToken = await authToken(collaboratorPage);
  const marker = `撤权公网验收-${Date.now()}`;
  let project: { id: number; version: number } | undefined;
  let memberId: number | undefined;

  try {
    project = await mutate(page, ownerToken, "researchProjects.create", { title: marker });
    const member = await mutate<{ id: number }>(page, ownerToken, "researchProjects.members.add", {
      projectId: project.id, username: ADMIN_USERNAME, role: "editor"
    });
    memberId = member.id;
    const manuscript = await mutate<{ id: number; version: number; revisionId: number }>(page, ownerToken,
      "researchManuscripts.create", { projectId: project.id, title: `${marker}-文稿`, firstHeading: "引言" });

    const unbound = await mutate<{ run: { id: string } }>(collaboratorPage, collaboratorToken, "agentRuns.start", {
      requestKey: randomUUID(), sessionId: `revocation-unbound-${Date.now()}`, goal: "查询平台学科资料"
    });
    const planDraft = await mutate<{ plan: { id: string; currentVersion: { id: string; contentHash: string } } }>(
      collaboratorPage, collaboratorToken, "researchPlans.create", {
        projectId: project.id,
        manuscriptId: manuscript.id,
        manuscriptVersion: manuscript.version,
        inputRevisionId: manuscript.revisionId,
        requestKey: randomUUID(),
        title: `${marker}-计划`,
        objective: "生成只依赖冻结论文版本的可审阅文本",
        constraints: [],
        sourceRequirements: []
      }
    );
    const approved = await mutate<typeof planDraft>(collaboratorPage, collaboratorToken, "researchPlans.decide", {
      projectId: project.id,
      planId: planDraft.plan.id,
      planVersionId: planDraft.plan.currentVersion.id,
      contentHash: planDraft.plan.currentVersion.contentHash,
      decision: "approve",
      decisionKey: randomUUID()
    });

    const bypass = await collaboratorPage.request.post(`${BASE}/trpc/agentRuns.start`, {
      headers: { authorization: `Bearer ${collaboratorToken}`, "x-local-auth-token": collaboratorToken },
      data: {
        requestKey: randomUUID(), sessionId: `revocation-bypass-${Date.now()}`, goal: "绕过批准计划",
        researchContext: {
          projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: manuscript.version,
          inputRevisionId: manuscript.revisionId, sourceSnapshotIds: []
        }
      }
    });
    expect(bypass.status()).toBe(400);

    const bound = await mutate<{ run: { id: string } }>(collaboratorPage, collaboratorToken, "researchPlans.startRun", {
      projectId: project.id,
      planId: approved.plan.id,
      planVersionId: approved.plan.currentVersion.id,
      contentHash: approved.plan.currentVersion.contentHash,
      requestKey: randomUUID(),
      sessionId: `revocation-bound-${Date.now()}`,
      sourceSnapshotIds: []
    });
    let approvalSubmitted = false;
    await expect.poll(async () => {
      const status = await query<{ run: {
        status: string;
        version: number;
        planNodes: Array<{
          id: string;
          status: string;
          version: number;
          approvalContext: { approvalHash: string } | null;
        }>;
      } }>(collaboratorPage, collaboratorToken,
        "agentRuns.status", { id: bound.run.id });
      if (status.data?.run.status === "waiting_for_user" && !approvalSubmitted) {
        const waitingNode = status.data.run.planNodes.find((node) =>
          node.status === "waiting_for_user" && node.approvalContext?.approvalHash);
        if (waitingNode?.approvalContext) {
          await mutate(collaboratorPage, collaboratorToken, "agentRuns.decideNode", {
            id: bound.run.id,
            nodeId: waitingNode.id,
            decision: "approve",
            requestKey: randomUUID(),
            expectedRunVersion: status.data.run.version,
            expectedNodeVersion: waitingNode.version,
            approvalHash: waitingNode.approvalContext.approvalHash
          });
          approvalSubmitted = true;
        }
      }
      return status.data?.run.status;
    }, { timeout: 30_000 }).toBe("completed");

    const removed = await mutate<{ cancelledRunCount: number }>(page, ownerToken, "researchProjects.members.remove", {
      projectId: project.id, memberId
    });
    memberId = undefined;
    expect(removed.cancelledRunCount).toBe(0);

    const hiddenStatus = await query(collaboratorPage, collaboratorToken, "agentRuns.status", { id: bound.run.id });
    expect(hiddenStatus.response.status()).toBe(404);
    const hiddenEvents = await query(collaboratorPage, collaboratorToken, "agentRuns.events", {
      id: bound.run.id, afterId: 0, limit: 20
    });
    expect(hiddenEvents.response.status()).toBe(404);
    const list = await query<{ items: Array<{ id: string; answer?: string | null }> }>(collaboratorPage, collaboratorToken,
      "agentRuns.list", { limit: 50 });
    expect(list.response.ok()).toBeTruthy();
    expect(list.data?.items.some((item) => item.id === unbound.run.id)).toBe(true);
    expect(list.data?.items.some((item) => item.id === bound.run.id)).toBe(false);
    expect(JSON.stringify(list.data)).not.toContain(marker);
  } finally {
    if (project) {
      if (memberId) {
        await page.request.post(`${BASE}/trpc/researchProjects.members.remove`, {
          headers: { authorization: `Bearer ${ownerToken}`, "x-local-auth-token": ownerToken },
          data: { projectId: project.id, memberId }
        });
      }
      await page.request.post(`${BASE}/trpc/researchProjects.archive`, {
        headers: { authorization: `Bearer ${ownerToken}`, "x-local-auth-token": ownerToken },
        data: { projectId: project.id, version: project.version }
      });
    }
    await collaboratorContext.close();
  }
});
