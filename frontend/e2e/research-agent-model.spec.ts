import { expect, test, type Locator, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { validateResearchPlan } from "../../backend/src/lib/research-plan-contract.js";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  exportViewports, openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, readExportResponse,
  type ExportAccount, type ExportDatabase
} from "./helpers/export-loop.js";

// The coordinator owns the existing API, frontend, MySQL and local model fixture processes.
// Do not import backend env/client modules, launch services, or record authenticated traffic.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({
  baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off", actionTimeout: 10_000, navigationTimeout: 20_000
});

const MODEL_FIXTURE_URL = "http://127.0.0.1:8791/v1";
const fixtureText = (kind: string) => `Local model fixture ${kind}. Complete research text for browser acceptance. Evidence gaps are explicit; no external research was performed.`;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type PlanView = { plan: { id: string; currentVersion: {
  id: string; contentHash: string; status: string; plannerSource: string
} } };
type RunView = {
  id: string; status: string; currentStep: number; answer: string | null;
  researchContext: { projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: number | null };
  researchBudget: { mode: string; inputTokens: number; outputTokens: number; costMicros: number;
    unknownCalls: number; maxTokens: number; maxCostMicros: number };
  planNodes: Array<{ key: string; title: string; status: string; attempt: number;
    usedInputTokens: number; usedOutputTokens: number; activeWallTimeMs: number; outputHash: string | null }>;
};
type ManuscriptView = {
  id: number; version: number; currentRevisionId: number;
  currentRevision: { id: number; revisionNo: number; contentHash: string };
  sections: Array<{ sectionKey: string; heading: string; level: number; sortOrder: number; content: string }>;
};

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

async function expectNoOverflow(page: Page, surface?: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth))
    .toBeLessThanOrEqual(1);
  if (!surface) return;
  await expect(surface).toBeVisible();
  expect(await surface.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1
      && element.scrollWidth <= element.clientWidth + 1;
  }), "The budget or review surface must fit the viewport without clipping").toBe(true);
}

async function expectBudget(page: Page, current: Locator, calls: number) {
  const budget = current.getByLabel("研究任务模型用量", { exact: true });
  await expect(budget).toContainText(`已用及预留：${calls * 38} / 163,000 token`);
  await expect(budget).toContainText("费用预算占用：");
  await expect(budget).not.toContainText("待确认用量");
  await budget.scrollIntoViewIfNeeded();
  await expectNoOverflow(page, budget);
  expect(await budget.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll("span")].every((span) => {
      const range = document.createRange();
      range.selectNodeContents(span);
      return [...range.getClientRects()].every((rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1);
    });
  }), "Every budget label must wrap inside the visible budget area").toBe(true);
}

async function manuscriptFingerprint(database: ExportDatabase, manuscriptId: number) {
  const { db, schema: s } = database;
  const [head] = await db.select({ version: s.researchManuscripts.version, revisionId: s.researchManuscripts.currentRevisionId })
    .from(s.researchManuscripts).where(eq(s.researchManuscripts.id, manuscriptId));
  const revisions = await db.select({ id: s.manuscriptRevisions.id, contentHash: s.manuscriptRevisions.contentHash,
    parentRevisionId: s.manuscriptRevisions.parentRevisionId }).from(s.manuscriptRevisions)
    .where(eq(s.manuscriptRevisions.manuscriptId, manuscriptId)).orderBy(asc(s.manuscriptRevisions.id));
  const sections = await db.select({ revisionId: s.manuscriptSections.revisionId, sectionKey: s.manuscriptSections.sectionKey,
    contentHash: s.manuscriptSections.contentHash, content: s.manuscriptSections.content }).from(s.manuscriptSections)
    .where(eq(s.manuscriptSections.manuscriptId, manuscriptId)).orderBy(asc(s.manuscriptSections.id));
  return { head, revisions, sections: sections.map(({ content, ...safe }) => ({ ...safe, actualHash: digest(content) })) };
}

async function cleanup(database: ExportDatabase, accounts: ExportAccount[]) {
  if (!accounts.length) return;
  const { db, schema: s } = database;
  const accountIds = accounts.map((account) => account.id);
  // Discover by private ownership even when a UI assertion failed before its creation response was captured.
  const projects = await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.ownerId, accountIds));
  const projectIds = projects.map((project) => project.id);
  const runs = await db.select({ id: s.agentRuns.id, status: s.agentRuns.status }).from(s.agentRuns).where(inArray(s.agentRuns.userId, accountIds));
  expect(runs.every((run) => ["completed", "failed", "cancelled", "partial"].includes(run.status)), "Stop private runs before deleting their fixtures").toBe(true);
  const runIds = runs.map((run) => run.id);
  await db.transaction(async (tx) => {
    if (runIds.length) {
      await tx.update(s.agentRunResearchBindings).set({ outputProposalId: null }).where(inArray(s.agentRunResearchBindings.runId, runIds));
    }
    // Proposal sections and proposals must precede both their agent run and accepted revision.
    if (projectIds.length) {
      await tx.delete(s.manuscriptProposalSections).where(inArray(s.manuscriptProposalSections.projectId, projectIds));
      await tx.delete(s.manuscriptProposals).where(inArray(s.manuscriptProposals.projectId, projectIds));
      await tx.delete(s.manuscriptDraftSections).where(inArray(s.manuscriptDraftSections.projectId, projectIds));
      await tx.delete(s.manuscriptDrafts).where(inArray(s.manuscriptDrafts.projectId, projectIds));
    }
    if (runIds.length) {
      await tx.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
      await tx.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
      await tx.delete(s.agentRunResearchSources).where(inArray(s.agentRunResearchSources.runId, runIds));
      await tx.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
      await tx.delete(s.agentRunEvents).where(inArray(s.agentRunEvents.runId, runIds));
      await tx.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
      await tx.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
    }
    if (projectIds.length) {
      await tx.update(s.researchPlans).set({ currentVersionId: null }).where(inArray(s.researchPlans.projectId, projectIds));
      const versions = await tx.select({ id: s.researchPlanVersions.id }).from(s.researchPlanVersions)
        .where(inArray(s.researchPlanVersions.projectId, projectIds)).orderBy(desc(s.researchPlanVersions.versionNo));
      for (const version of versions) await tx.delete(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, version.id));
      await tx.delete(s.researchPlans).where(inArray(s.researchPlans.projectId, projectIds));
      await tx.update(s.researchManuscripts).set({ currentRevisionId: null }).where(inArray(s.researchManuscripts.projectId, projectIds));
      await tx.delete(s.manuscriptSections).where(inArray(s.manuscriptSections.projectId, projectIds));
      const revisions = await tx.select({ id: s.manuscriptRevisions.id }).from(s.manuscriptRevisions)
        .where(inArray(s.manuscriptRevisions.projectId, projectIds)).orderBy(desc(s.manuscriptRevisions.revisionNo));
      for (const revision of revisions) await tx.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.id, revision.id));
      await tx.delete(s.researchManuscripts).where(inArray(s.researchManuscripts.projectId, projectIds));
      await tx.delete(s.projectMembers).where(inArray(s.projectMembers.projectId, projectIds));
      await tx.delete(s.researchProjects).where(inArray(s.researchProjects.id, projectIds));
    }
  });
  await removeExportAccounts(database, accounts);
  expect(await db.select({ id: s.agentRuns.id }).from(s.agentRuns).where(inArray(s.agentRuns.userId, accountIds))).toEqual([]);
  if (projectIds.length) {
    expect(await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.id, projectIds))).toEqual([]);
  }
}

for (const viewport of exportViewports) {
  test.describe(`model research ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });

    test("consented model DAG preserves the manuscript until manual proposal acceptance", async ({ page }, testInfo) => {
      test.setTimeout(150_000);
      expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
      expect(process.env.RESEARCH_EXECUTOR_MODE).toBe("model");
      expect(process.env.RESEARCH_EXECUTOR_MODEL_ID).toBe("customer-openai");
      expect(process.env.CUSTOM_LLM_BASE_URL?.replace(/\/+$/, "") === MODEL_FIXTURE_URL,
        "The coordinator must configure only the local 8791 model fixture").toBe(true);
      // The fixture must read node.kind from system <authoritative_task> JSON.
      // User <untrusted_data> contains manuscript/evidence/dependencies, not the node definition.
      const database = await openExportDatabase();
      const { db, schema: s } = database;
      const marker = `e2e-model-${randomUUID()}`;
      let accounts: ExportAccount[] = [];
      let runId: string | undefined;
      let pageErrorCount = 0;
      let externalRequests = 0;
      page.on("pageerror", () => { pageErrorCount += 1; });
      await page.context().route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
        externalRequests += 1;
        await route.abort("blockedbyclient");
      });
      await page.context().routeWebSocket((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), (socket) => {
        externalRequests += 1;
        socket.close();
      });
      const status = async () => exportSuccess(await browserExportQuery<{ run: RunView }>(page, "agentRuns.status", { id: runId })).run;
      try {
        accounts = await createExportAccounts(database, marker);
        await loginExportAccount(page, accounts.find((account) => account.role === "user")!);
        await page.goto("/research");
        await page.getByLabel("项目名称", { exact: true }).fill(marker);
        const creatingProject = page.waitForResponse((response) => procedureNames(response).includes("researchProjects.create"));
        await page.getByRole("button", { name: "创建项目", exact: true }).click();
        const project = await readExportResponse<{ id: number }>(await creatingProject, "researchProjects.create");
        await expect(page).toHaveURL(`/research/${project.id}`);
        await expect(page.getByRole("heading", { name: marker, exact: true })).toBeVisible();
        await page.getByLabel("文稿名称", { exact: true }).fill("Model browser manuscript");
        const creatingManuscript = page.waitForResponse((response) => procedureNames(response).includes("researchManuscripts.create"));
        await page.getByRole("button", { name: "创建第一份文稿", exact: true }).click();
        const created = await readExportResponse<{ id: number }>(await creatingManuscript, "researchManuscripts.create");
        const manuscript = async () => exportSuccess(await browserExportQuery<ManuscriptView>(page, "researchManuscripts.byId", {
          projectId: project.id, manuscriptId: created.id
        }));
        const initial = await manuscript();
        // Seed a nonempty confirmed baseline through the real API, without editing an autosaved draft.
        await mutate(page, "researchManuscripts.commitRevision", {
          projectId: project.id, manuscriptId: created.id, manuscriptVersion: initial.version,
          baseRevisionId: initial.currentRevision.id, idempotencyKey: randomUUID(), changeSummary: "Synthetic baseline fixture",
          sections: initial.sections.map((section) => ({
            sectionKey: section.sectionKey, heading: section.heading, level: section.level, sortOrder: section.sortOrder,
            content: "Synthetic confirmed baseline. Model output requires a separate manual acceptance."
          }))
        });
        const original = await manuscript();
        expect(original.currentRevision.revisionNo).toBe(2);
        const fingerprint = await manuscriptFingerprint(database, created.id);

        await page.goto("/agent");
        await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption(String(project.id));
        await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption(String(created.id));
        await expect(page.getByText(`将固定输入 revision #${original.currentRevision.id}`, { exact: true })).toBeVisible();
        await page.getByLabel("任务目标", { exact: true }).fill("Review the synthetic baseline, write a complete research draft, and state evidence gaps.");
        const creatingPlan = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.create"));
        await page.getByRole("button", { name: "生成可审阅计划", exact: true }).click();
        const draft = await readExportResponse<PlanView>(await creatingPlan, "researchPlans.create");
        expect(draft.plan.currentVersion.status).toBe("draft");
        expect(draft.plan.currentVersion.plannerSource).toBe("deterministic");
        const [version] = await db.select({ id: s.researchPlanVersions.id, planJson: s.researchPlanVersions.planJson })
          .from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, draft.plan.currentVersion.id));
        expect(Boolean(version)).toBe(true);
        const plan = validateResearchPlan(version!.planJson);
        expect(plan.plan.budget.maxTokens).toBe(163_000);
        expect(plan.topologicalOrder).toEqual(["retrieve", "analyze", "draft", "review"]);
        const approval = page.getByLabel("研究计划审批", { exact: true });
        const approving = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.decide"));
        await approval.getByRole("button", { name: "批准并锁定 v1", exact: true }).click();
        const approved = await readExportResponse<PlanView>(await approving, "researchPlans.decide");
        expect(approved.plan.currentVersion.status).toBe("approved");
        expect(approved.plan.currentVersion.contentHash).toBe(plan.contentHash);
        const start = approval.getByRole("button", { name: "按 v1 启动（未绑定上下文包）", exact: true });
        await expect(start).toBeDisabled();
        const consent = approval.getByRole("checkbox", { name: /^同意将本任务的冻结文稿、资料和节点结果发送至模型/ });
        await expect(consent).not.toBeChecked();
        await consent.check();
        await expect(start).toBeEnabled();
        const starting = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.startRun"));
        await start.click();
        runId = (await readExportResponse<{ run: RunView }>(await starting, "researchPlans.startRun")).run.id;

        const current = page.getByLabel("当前任务", { exact: true });
        const execution = current.getByLabel("计划节点执行", { exact: true });
        await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 45_000 });
        const waiting = await status();
        expect({ status: waiting.status, currentStep: waiting.currentStep }).toEqual({ status: "waiting_for_user", currentStep: 3 });
        expect(waiting.planNodes.map((node) => [node.key, node.status, node.attempt])).toEqual([
          ["retrieve", "succeeded", 1], ["analyze", "succeeded", 1], ["draft", "succeeded", 1], ["review", "waiting_for_user", 0]
        ]);
        expect(waiting.researchBudget).toMatchObject({ mode: "model", inputTokens: 62, outputTokens: 14,
          costMicros: 90, unknownCalls: 0, maxTokens: 163_000 });
        await expect(execution.getByRole("listitem")).toHaveCount(4);
        await expectBudget(page, current, 2);
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        const [run] = await db.select({ id: s.agentRuns.id, state: s.agentRuns.state }).from(s.agentRuns).where(eq(s.agentRuns.publicId, runId));
        expect(Boolean(run)).toBe(true);
        const snapshot = (run!.state as { researchExecution: { mode: string; config: {
          modelId: string; maxOutputTokens: number; timeoutMs: number; inputMicrosPerMillion: number; outputMicrosPerMillion: number
        }; limits: { maxTokens: number; maxCostMicros: number; maxWallTimeMs: number } } }).researchExecution;
        expect(snapshot.mode).toBe("model");
        expect(snapshot.config.modelId).toBe("customer-openai");
        expect({ maxOutputTokens: snapshot.config.maxOutputTokens, timeoutMs: snapshot.config.timeoutMs,
          inputMicrosPerMillion: snapshot.config.inputMicrosPerMillion, outputMicrosPerMillion: snapshot.config.outputMicrosPerMillion })
          .toEqual({ maxOutputTokens: 4_096, timeoutMs: 45_000, inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 });
        expect(snapshot.limits).toEqual({ maxTokens: 163_000, maxCostMicros: plan.plan.budget.maxCostMicros, maxWallTimeMs: plan.plan.budget.maxWallTimeMs });
        const calls = () => db.select({ id: s.agentRunSteps.id, status: s.agentRunSteps.status, args: s.agentRunSteps.args,
          result: s.agentRunSteps.result, latencyMs: s.agentRunSteps.latencyMs }).from(s.agentRunSteps)
          .where(and(eq(s.agentRunSteps.runId, run!.id), eq(s.agentRunSteps.kind, "research_model"))).orderBy(asc(s.agentRunSteps.id));
        expect((await calls()).map((call) => (call.args as { nodeKey: string }).nodeKey)).toEqual(["analyze", "draft"]);

        await page.reload();
        await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible();
        await expectBudget(page, current, 2);
        const gate = current.getByLabel("节点人工确认", { exact: true });
        await expect(gate).toContainText("执行前人工确认");
        await expect(gate).toContainText("研究文本起草");
        await expect(gate).toContainText(fixtureText("draft"));
        const screenshotMasks = [
          page.locator(".prose, textarea"), approval.locator(":scope > p"),
          gate.locator(":scope > div").first(), current.getByLabel("任务事件", { exact: true })
        ];
        await page.screenshot({
          path: testInfo.outputPath(`model-waiting-${viewport.width}.png`), fullPage: true,
          animations: "disabled", mask: screenshotMasks, maskColor: "#737373"
        });
        const deciding = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.decideNode"));
        await gate.getByRole("button", { name: "批准并继续复核", exact: true }).click();
        await readExportResponse(await deciding, "agentRuns.decideNode");
        await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 45_000 });
        const completed = await status();
        expect({ status: completed.status, currentStep: completed.currentStep }).toEqual({ status: "completed", currentStep: 4 });
        expect(completed.planNodes.map((node) => [node.key, node.status, node.usedInputTokens, node.usedOutputTokens])).toEqual([
          ["retrieve", "succeeded", 0, 0], ["analyze", "succeeded", 31, 7], ["draft", "succeeded", 31, 7], ["review", "succeeded", 31, 7]
        ]);
        expect(completed.researchBudget).toMatchObject({ inputTokens: 93, outputTokens: 21, costMicros: 135, unknownCalls: 0, maxTokens: 163_000 });
        const settled = await calls();
        expect(settled.map((call) => (call.args as { nodeKey: string }).nodeKey)).toEqual(["analyze", "draft", "review"]);
        for (const call of settled) {
          expect(call.status).toBe("completed");
          const result = call.result as { accounting: string; usage: { inputTokens: number; outputTokens: number; costMicros: number } };
          expect(result.accounting).toBe("verified");
          expect({ inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, costMicros: result.usage.costMicros })
            .toEqual({ inputTokens: 31, outputTokens: 7, costMicros: 45 });
          expect(call.latencyMs).toBeGreaterThanOrEqual(0);
        }
        const modelOutputs = await db.select({ key: s.researchPlanNodeRuns.nodeKey, outputContent: s.researchPlanNodeRuns.outputContent })
          .from(s.researchPlanNodeRuns).where(and(eq(s.researchPlanNodeRuns.runId, run!.id),
            inArray(s.researchPlanNodeRuns.nodeKey, ["analyze", "draft", "review"])));
        expect(modelOutputs).toHaveLength(3);
        for (const node of modelOutputs) expect(digest(node.outputContent ?? "")).toBe(digest(fixtureText(node.key)));
        expect(Boolean(completed.answer?.trim())).toBe(true);
        expect(digest(completed.answer!)).toBe(digest(fixtureText("review")));
        await expect(current.getByLabel("任务结果", { exact: true })).toBeVisible();
        await expect(current.getByLabel("任务结果", { exact: true }).locator(".prose")).toHaveText(fixtureText("review"));
        await expectBudget(page, current, 3);
        await page.screenshot({
          path: testInfo.outputPath(`model-completed-${viewport.width}.png`), fullPage: true,
          animations: "disabled", mask: screenshotMasks, maskColor: "#737373"
        });
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        await page.reload();
        await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible();
        await expectBudget(page, current, 3);
        expect(digest((await status()).answer!)).toBe(digest(completed.answer!));
        expect((await calls()).map((call) => call.id)).toEqual(settled.map((call) => call.id));

        await current.getByRole("combobox", { name: "把结果建议写入章节", exact: true }).selectOption(original.sections[0].sectionKey);
        const proposing = page.waitForResponse((response) => procedureNames(response).includes("researchProposals.createFromAgentRun"));
        await current.getByRole("button", { name: "保存为待审文稿建议", exact: true }).click();
        const proposed = await readExportResponse<{ proposal: { id: number; status: string; baseRevisionId: number } }>(await proposing, "researchProposals.createFromAgentRun");
        expect(proposed.proposal.status).toBe("pending");
        expect(proposed.proposal.baseRevisionId).toBe(original.currentRevision.id);
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        const [proposal] = await db.select({ status: s.manuscriptProposals.status, acceptedRevisionId: s.manuscriptProposals.acceptedRevisionId,
          agentRunId: s.manuscriptProposals.agentRunId }).from(s.manuscriptProposals).where(eq(s.manuscriptProposals.id, proposed.proposal.id));
        expect(proposal).toEqual({ status: "pending", acceptedRevisionId: null, agentRunId: run!.id });
        const [proposedSection] = await db.select({ content: s.manuscriptProposalSections.content }).from(s.manuscriptProposalSections)
          .where(and(eq(s.manuscriptProposalSections.proposalId, proposed.proposal.id), eq(s.manuscriptProposalSections.sectionKey, original.sections[0].sectionKey)));
        expect(digest(proposedSection!.content)).toBe(digest(completed.answer!));
        await current.getByRole("link", { name: "现在审阅", exact: true }).click();
        await expect(page).toHaveURL(`/research/${project.id}`);
        await expect(page.getByText(/^当前版本 v2/)).toBeVisible();
        await page.getByRole("button", { name: new RegExp(`Agent 任务 ${runId.slice(0, 8)}`) }).click();
        const review = page.getByRole("dialog", { name: "审阅持久建议", exact: true });
        await expect(review).toContainText("固定基线");
        await expectNoOverflow(page, review.locator(":scope > div"));
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        const accepting = page.waitForResponse((response) => procedureNames(response).includes("researchProposals.accept"));
        await review.getByRole("button", { name: "接受并创建新版本", exact: true }).click();
        const accepted = await readExportResponse<{ proposal: { status: string }; revision: { id: number; parentRevisionId: number; revisionNo: number } }>(await accepting, "researchProposals.accept");
        expect(accepted.proposal.status).toBe("accepted");
        expect(accepted.revision.parentRevisionId).toBe(original.currentRevision.id);
        expect(accepted.revision.revisionNo).toBe(3);
        await expect(review).toHaveCount(0);
        await expect(page.getByText(/^当前版本 v3/)).toBeVisible();
        const finalManuscript = await manuscript();
        expect(finalManuscript.currentRevision.id).toBe(accepted.revision.id);
        expect(digest(finalManuscript.sections[0].content)).toBe(digest(completed.answer!));
        const after = await manuscriptFingerprint(database, created.id);
        expect(after.revisions).toHaveLength(fingerprint.revisions.length + 1);
        expect(after.revisions.filter((revision) => revision.id !== accepted.revision.id)).toEqual(fingerprint.revisions);
        expect(after.sections.filter((section) => section.revisionId !== accepted.revision.id)).toEqual(fingerprint.sections);
        await page.reload();
        await expect(page.getByText(/^当前版本 v3/)).toBeVisible();
        await expect.poll(async () => digest(await page.getByRole("textbox", { name: "正文", exact: true }).first().inputValue())).toBe(digest(completed.answer!));
        await expectNoOverflow(page);
        expect(externalRequests).toBe(0);
        expect(pageErrorCount).toBe(0);
      } finally {
        try {
          if (accounts.length) {
            const ownedRuns = await db.select({ publicId: s.agentRuns.publicId, status: s.agentRuns.status }).from(s.agentRuns)
              .where(inArray(s.agentRuns.userId, accounts.map((account) => account.id)));
            for (const run of ownedRuns) {
              if (!["completed", "failed", "cancelled", "partial"].includes(run.status) && !page.isClosed()) {
                await mutate(page, "agentRuns.cancel", { id: run.publicId });
              }
            }
          }
        } finally {
          try {
            await page.close();
            await cleanup(database, accounts);
          } finally { await database.pool.end(); }
        }
      }
    });
  });
}
