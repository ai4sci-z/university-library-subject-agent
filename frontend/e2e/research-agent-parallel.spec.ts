import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { and, eq, inArray } from "drizzle-orm";
import { validateResearchPlan, type ResearchPlanNode } from "../../backend/src/lib/research-plan-contract.js";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount, type ExportDatabase
} from "./helpers/export-loop.js";

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, viewport: { width: 1280, height: 900 },
  storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });

type PlanView = { plan: { id: string; currentVersion: {
  id: string; contentHash: string; status: string; plannerSource: string
} } };
type RunView = { id: string; status: string; currentStep: number; answer: string | null;
  planNodes: Array<{ key: string; status: string; attempt: number; dependencyKeys: string[];
    outputHash: string | null; usedInputTokens: number; usedOutputTokens: number }> };

async function mutate<T>(page: Page, procedure: string, input: Record<string, unknown>): Promise<T> {
  const reply = await page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${origin}/trpc/${procedure}`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
      body: JSON.stringify(input)
    });
    const body = await response.json();
    return { status: response.status, data: body.result?.data,
      error: body.error ? { code: body.error.data?.code, message: body.error.message } : undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
  return exportSuccess<T>(reply);
}

async function attachJson(testInfo: TestInfo, name: string, value: unknown) {
  const path = testInfo.outputPath(`${name}.json`);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  await testInfo.attach(name, { path, contentType: "application/json" });
}

async function removeResearchFixture(database: ExportDatabase, accounts: ExportAccount[], projectId?: number) {
  const { db, schema: s } = database;
  const accountIds = accounts.map(account => account.id);
  const runs = accountIds.length ? await db.select({ id: s.agentRuns.id }).from(s.agentRuns)
    .where(inArray(s.agentRuns.userId, accountIds)) : [];
  const runIds = runs.map(run => run.id);
  // The same FK order as the parallel integration fixture; all rows belong to private accounts.
  await db.transaction(async tx => {
    if (runIds.length) {
      await tx.update(s.agentRunResearchBindings).set({ outputProposalId: null }).where(inArray(s.agentRunResearchBindings.runId, runIds));
      await tx.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
      await tx.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
      await tx.delete(s.agentRunResearchSources).where(inArray(s.agentRunResearchSources.runId, runIds));
      await tx.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
      await tx.delete(s.agentRunEvents).where(inArray(s.agentRunEvents.runId, runIds));
      await tx.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
      await tx.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
    }
    if (projectId) {
      const plans = await tx.select({ id: s.researchPlans.id }).from(s.researchPlans).where(eq(s.researchPlans.projectId, projectId));
      const planIds = plans.map(plan => plan.id);
      if (planIds.length) {
        await tx.update(s.researchPlans).set({ currentVersionId: null }).where(inArray(s.researchPlans.id, planIds));
        await tx.delete(s.researchPlanVersions).where(inArray(s.researchPlanVersions.planId, planIds));
        await tx.delete(s.researchPlans).where(inArray(s.researchPlans.id, planIds));
      }
      const manuscripts = await tx.select({ id: s.researchManuscripts.id }).from(s.researchManuscripts)
        .where(eq(s.researchManuscripts.projectId, projectId));
      for (const manuscript of manuscripts) {
        await tx.update(s.researchManuscripts).set({ currentRevisionId: null }).where(eq(s.researchManuscripts.id, manuscript.id));
        await tx.delete(s.manuscriptSections).where(eq(s.manuscriptSections.manuscriptId, manuscript.id));
        await tx.delete(s.manuscriptProposals).where(eq(s.manuscriptProposals.manuscriptId, manuscript.id));
        await tx.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.manuscriptId, manuscript.id));
      }
      await tx.delete(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, projectId));
      await tx.delete(s.projectMembers).where(eq(s.projectMembers.projectId, projectId));
      await tx.delete(s.researchProjects).where(eq(s.researchProjects.id, projectId));
    }
  });
  await removeExportAccounts(database, accounts);
  if (accountIds.length) expect(await db.select({ id: s.agentRuns.id }).from(s.agentRuns)
    .where(inArray(s.agentRuns.userId, accountIds))).toEqual([]);
  if (runIds.length) {
    expect(await db.select({ id: s.researchPlanNodeRuns.id }).from(s.researchPlanNodeRuns)
      .where(inArray(s.researchPlanNodeRuns.runId, runIds))).toEqual([]);
    expect(await db.select({ id: s.agentRunEvents.id }).from(s.agentRunEvents)
      .where(inArray(s.agentRunEvents.runId, runIds))).toEqual([]);
  }
  if (projectId) {
    expect(await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(eq(s.researchProjects.id, projectId))).toEqual([]);
    expect(await db.select({ id: s.researchPlans.id }).from(s.researchPlans).where(eq(s.researchPlans.projectId, projectId))).toEqual([]);
    expect(await db.select({ id: s.researchManuscripts.id }).from(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, projectId))).toEqual([]);
  }
  return { accountIds, projectId, runIds, fixtureRowsRemoved: true };
}

test("parallel DAG branches join, await review, complete and survive reload through real APIs", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
  const database = await openExportDatabase();
  const { db, schema: s } = database;
  const marker = `e2e-parallel-${randomUUID()}`;
  let accounts: ExportAccount[] = [];
  let project: { id: number } | undefined;
  let runId: string | undefined;
  const errors: string[] = [];
  let externalRequests = 0;
  page.on("pageerror", error => errors.push(error.message));
  await page.context().route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
    externalRequests += 1;
    await route.abort("blockedbyclient");
  });
  await page.context().routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
    externalRequests += 1;
    socket.close();
  });
  const status = async () => exportSuccess(await browserExportQuery<{ run: RunView }>(page, "agentRuns.status", { id: runId })).run;
  try {
    accounts = await createExportAccounts(database, marker);
    await loginExportAccount(page, accounts.find(account => account.role === "user")!);
    project = await mutate(page, "researchProjects.create", { title: marker });
    const manuscript = await mutate<{ id: number; version: number; revisionId: number }>(page, "researchManuscripts.create", {
      projectId: project.id, title: "Parallel browser manuscript", firstHeading: "Introduction"
    });
    const draft = await mutate<PlanView>(page, "researchPlans.create", {
      projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.revisionId, requestKey: randomUUID(), title: "Parallel browser plan",
      objective: "Synthesize frozen research input and review the draft", constraints: [], sourceRequirements: []
    });
    expect(draft.plan.currentVersion).toMatchObject({ status: "draft", plannerSource: "deterministic" });
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, draft.plan.currentVersion.id));
    expect(version?.status).toBe("draft");
    const base = validateResearchPlan(version!.planJson).plan;
    const branches = ["a", "b", "c"];
    const node = (key: string, kind: ResearchPlanNode["kind"], dependsOn: string[] = []): ResearchPlanNode => ({
      key, title: key, kind, dependsOn, instructions: `Execute ${key} using frozen input`,
      requiresUserApproval: kind === "review", sourceRequirements: [],
      budget: { maxTokens: 1_000, maxWallTimeMs: 30_000, maxToolCalls: 1 }
    });
    const dag = validateResearchPlan({ ...base,
      budget: { maxTokens: 8_000, maxCostMicros: 0, maxWallTimeMs: 240_000, maxToolCalls: 8, maxConcurrency: 2 },
      nodes: [...branches.flatMap(branch => [node(`${branch}-retrieve`, "retrieve"), node(`${branch}-analyze`, "analyze", [`${branch}-retrieve`])]),
        node("join", "draft", branches.map(branch => `${branch}-analyze`)), node("review", "review", ["join"])]
    });
    const [updated] = await db.update(s.researchPlanVersions).set({
      planJson: dag.plan, contentHash: dag.contentHash, topologicalOrder: dag.topologicalOrder
    }).where(and(eq(s.researchPlanVersions.id, version!.id), eq(s.researchPlanVersions.status, "draft")));
    expect(updated.affectedRows).toBe(1);

    await page.goto("/agent");
    const approval = page.getByLabel("研究计划审批", { exact: true });
    await expect(approval).toContainText("确定性 Planner");
    await expect(approval.getByRole("listitem")).toHaveText(dag.topologicalOrder);
    const pendingApproval = page.waitForResponse(response => procedureNames(response).includes("researchPlans.decide"));
    await approval.getByRole("button", { name: "批准并锁定 v1", exact: true }).click();
    const approved = await readExportResponse<PlanView>(await pendingApproval, "researchPlans.decide");
    expect(approved.plan.currentVersion).toMatchObject({ status: "approved", contentHash: dag.contentHash });
    const pendingStart = page.waitForResponse(response => procedureNames(response).includes("researchPlans.startRun"));
    await approval.getByRole("button", { name: "按 v1 启动（未绑定上下文包）", exact: true }).click();
    const started = await readExportResponse<{ run: RunView }>(await pendingStart, "researchPlans.startRun");
    runId = started.run.id;

    const current = page.getByLabel("当前任务", { exact: true });
    const execution = current.getByLabel("计划节点执行", { exact: true });
    const nodeRow = (key: string) => execution.getByRole("listitem").filter({ has: page.locator("b", { hasText: new RegExp(`^\\d+\\. ${key}$`) }) });
    await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(execution.getByRole("listitem")).toHaveCount(8);
    const waiting = await status();
    expect(waiting).toMatchObject({ id: runId, status: "waiting_for_user", currentStep: 7 });
    expect(waiting.planNodes.map(item => item.key)).toEqual(dag.topologicalOrder);
    for (const spec of dag.plan.nodes) {
      const persisted = waiting.planNodes.find(item => item.key === spec.key)!;
      expect(persisted.dependencyKeys).toEqual(spec.dependsOn);
      expect(persisted).toMatchObject({ status: spec.key === "review" ? "waiting_for_user" : "succeeded", attempt: spec.key === "review" ? 0 : 1 });
      await expect(nodeRow(spec.key)).toContainText(spec.key === "review" ? "等待确认" : "已完成");
      if (spec.key !== "review") {
        expect(persisted.outputHash).toMatch(/^[a-f0-9]{64}$/);
        await expect(nodeRow(spec.key).locator("code[title]")).toHaveAttribute("title", persisted.outputHash!);
      }
    }
    await expect(nodeRow("join")).toContainText("a-analyze、b-analyze、c-analyze");
    const gate = nodeRow("review").getByLabel("节点人工确认", { exact: true });
    await expect(gate).toContainText("上游「join」已完成");
    await current.screenshot({ path: testInfo.outputPath("dag-waiting-review.png"), animations: "disabled" });
    await testInfo.attach("dag-waiting-review", { path: testInfo.outputPath("dag-waiting-review.png"), contentType: "image/png" });

    const pendingDecision = page.waitForResponse(response => procedureNames(response).includes("agentRuns.decideNode"));
    await gate.getByRole("button", { name: "批准并继续复核", exact: true }).click();
    const decisionResponse = await pendingDecision;
    await readExportResponse(decisionResponse, "agentRuns.decideNode");
    expect(procedureInput(decisionResponse.request(), "agentRuns.decideNode")).toMatchObject({ id: runId, decision: "approve" });
    await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 30_000 });
    const completed = await status();
    expect(completed).toMatchObject({ id: runId, status: "completed", currentStep: 8 });
    expect(completed.answer).toBeTruthy();
    for (const item of completed.planNodes) {
      expect(item).toMatchObject({ status: "succeeded", attempt: 1, usedInputTokens: 0, usedOutputTokens: 0 });
      expect(item.outputHash).toMatch(/^[a-f0-9]{64}$/);
      await expect(nodeRow(item.key)).toContainText("已完成");
    }
    const result = current.getByLabel("任务结果", { exact: true });
    await expect(result).toBeVisible();
    const resultBeforeReload = await result.innerText();
    await page.reload();
    await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible();
    await expect(execution.getByRole("listitem")).toHaveCount(8);
    await expect(result).toHaveText(resultBeforeReload, { useInnerText: true });
    const reloaded = await status();
    expect(reloaded.answer).toBe(completed.answer);
    expect(reloaded.planNodes).toEqual(completed.planNodes);
    expect(reloaded.status).toBe("completed");
    await expect(current.getByLabel("节点人工确认")).toHaveCount(0);
    for (const item of reloaded.planNodes) {
      await expect(nodeRow(item.key)).toContainText("已完成");
      await expect(nodeRow(item.key).locator("code[title]")).toHaveAttribute("title", item.outputHash!);
    }
    await current.screenshot({ path: testInfo.outputPath("dag-completed-reloaded.png"), animations: "disabled" });
    await testInfo.attach("dag-completed-reloaded", { path: testInfo.outputPath("dag-completed-reloaded.png"), contentType: "image/png" });
    await attachJson(testInfo, "dag-lifecycle", { marker, projectId: project.id, manuscriptId: manuscript.id,
      planContentHash: dag.contentHash, maxConcurrency: dag.plan.budget.maxConcurrency, waiting, completed, reloaded,
      productHttpMockCount: 0, externalRequests, errors });
    expect(externalRequests).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    try {
      if (runId && !page.isClosed()) {
        const latest = await status();
        if (!["completed", "failed", "cancelled"].includes(latest.status)) {
          await mutate(page, "agentRuns.cancel", { id: runId });
        }
      }
      await page.close();
      await attachJson(testInfo, "dag-cleanup", await removeResearchFixture(database, accounts, project?.id));
    } finally { await database.pool.end(); }
  }
});
