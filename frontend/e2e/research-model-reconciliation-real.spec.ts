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
test.skip(process.env.E2E_RESEARCH_MODEL_RECONCILIATION !== "1", "Run only with the coordinator's explicit --reconciliation mode.");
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
  id: string; version: number; status: string; currentStep: number; answer: string | null;
  researchContext: { projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: number | null };
  researchBudget: { mode: string; inputTokens: number; outputTokens: number; costMicros: number;
    unknownCalls: number; maxTokens: number; maxCostMicros: number };
  planNodes: Array<{ id: string; version: number; key: string; title: string; status: string; attempt: number;
    usedInputTokens: number; usedOutputTokens: number; usedCostMicros: number; activeWallTimeMs: number; outputHash: string | null }>;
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

type Usage = { inputTokens: number; outputTokens: number; reasoningTokens: number; costMicros: number };
type CallArgs = { nodeKey: string; nodeRunId: number; nodeVersion: number; reserved: Omit<Usage, "reasoningTokens">; reservedWallTimeMs: number };
type CallResult = { schemaVersion: number; accounting: string; usage?: Usage; reconciliation?: {
  decision: string; actorId: number; confirmedAt: string; requestKey: string; requestHash: string; referenceHash: string
} };
type CallsView = { items: Array<{ id: number; accounting: string; canReconcile: boolean; usage: Usage | null;
  reconciliation: { decision: string; confirmedAt: string } | null }>; runVersion: number; nextCursor: number | null };
type FixtureCounts = { calls: number; failures: number; successes: number; analyze: number; draft: number; review: number; outline: number };

async function fixtureCounts(decision: "receipt" | "reservation"): Promise<FixtureCounts> {
  const response = await fetch(`http://127.0.0.1:8791/__reconciliation/${decision}`, {
    redirect: "error", signal: AbortSignal.timeout(3000)
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function expectBudget(page: Page, current: Locator, usage: Omit<Usage, "reasoningTokens">, unknownCalls = 0) {
  const budget = current.getByLabel("研究任务模型用量", { exact: true });
  await expect(budget).toContainText(`已用及预留：${(usage.inputTokens + usage.outputTokens).toLocaleString("zh-CN")} / 163,000 token`);
  if (unknownCalls) await expect(budget).toContainText(`待确认用量 ${unknownCalls} 次`);
  else await expect(budget).not.toContainText("待确认用量");
  await expectNoOverflow(page, budget);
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
  if (runIds.length) {
    const calls = await db.select({ startedAt: s.agentRunSteps.startedAt, args: s.agentRunSteps.args })
      .from(s.agentRunSteps).where(and(inArray(s.agentRunSteps.runId, runIds), eq(s.agentRunSteps.kind, "research_model")));
    const lastWindow = Math.max(0, ...calls.map((call) => call.startedAt.getTime() + (call.args as CallArgs).reservedWallTimeMs + 1000));
    await expect.poll(() => Date.now() >= lastWindow, { timeout: 6000, intervals: [100, 200, 300] }).toBe(true);
  }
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
  const decision = viewport.width === 1280 ? "receipt" as const : "reservation" as const;
  test.describe(`real model reconciliation ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });

    test(`${decision} accounting remains failed until explicit retry and review approval`, async ({ page }, testInfo) => {
      test.setTimeout(150_000);
      expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
      expect(process.env.RESEARCH_EXECUTOR_MODE).toBe("model");
      expect(process.env.RESEARCH_EXECUTOR_MODEL_ID).toBe("customer-openai");
      expect(process.env.RESEARCH_EXECUTOR_TIMEOUT_MS).toBe("2000");
      expect(process.env.CUSTOM_LLM_BASE_URL?.replace(/\/+$/, "")).toBe(MODEL_FIXTURE_URL);
      expect(await fixtureCounts(decision)).toEqual({
        calls: 0, failures: 0, successes: 0, analyze: 0, draft: 0, review: 0, outline: 0
      });
      const database = await openExportDatabase();
      const { db, schema: s } = database;
      const marker = `e2e-reconciliation-${randomUUID()}`;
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
      const listCalls = async () => exportSuccess(await browserExportQuery<CallsView>(page, "agentRuns.modelCalls", { id: runId, limit: 20 }));
      try {
        accounts = await createExportAccounts(database, marker);
        const actor = accounts.find((account) => account.role === "user")!;
        await loginExportAccount(page, actor);
        await page.goto("/research");
        await page.getByLabel("项目名称", { exact: true }).fill(marker);
        const creatingProject = page.waitForResponse((response) => procedureNames(response).includes("researchProjects.create"));
        await page.getByRole("button", { name: "创建项目", exact: true }).click();
        const project = await readExportResponse<{ id: number }>(await creatingProject, "researchProjects.create");
        await expect(page).toHaveURL(`/research/${project.id}`);
        await page.getByLabel("文稿名称", { exact: true }).fill("Reconciliation fixture manuscript");
        const creatingManuscript = page.waitForResponse((response) => procedureNames(response).includes("researchManuscripts.create"));
        await page.getByRole("button", { name: "创建第一份文稿", exact: true }).click();
        const created = await readExportResponse<{ id: number }>(await creatingManuscript, "researchManuscripts.create");
        const manuscript = async () => exportSuccess(await browserExportQuery<ManuscriptView>(page, "researchManuscripts.byId", {
          projectId: project.id, manuscriptId: created.id
        }));
        const initial = await manuscript();
        await mutate(page, "researchManuscripts.commitRevision", {
          projectId: project.id, manuscriptId: created.id, manuscriptVersion: initial.version,
          baseRevisionId: initial.currentRevision.id, idempotencyKey: randomUUID(), changeSummary: "Synthetic reconciliation baseline",
          sections: initial.sections.map((section) => ({
            sectionKey: section.sectionKey, heading: section.heading, level: section.level, sortOrder: section.sortOrder,
            content: "Synthetic confirmed baseline. Accounting and retries must preserve this revision."
          }))
        });
        const original = await manuscript();
        expect(original.currentRevision.revisionNo).toBe(2);
        const fingerprint = await manuscriptFingerprint(database, created.id);

        await page.goto("/agent");
        await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption(String(project.id));
        await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption(String(created.id));
        await expect(page.getByText(`将固定输入 revision #${original.currentRevision.id}`, { exact: true })).toBeVisible();
        // The loopback fixture keys the one intentional failure exclusively from authoritative task.objective.
        await page.getByLabel("任务目标", { exact: true }).fill(
          `reconciliation-${decision}: Review the synthetic baseline, write a complete research draft, and state evidence gaps.`
        );
        const creatingPlan = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.create"));
        await page.getByRole("button", { name: "生成可审阅计划", exact: true }).click();
        const draft = await readExportResponse<PlanView>(await creatingPlan, "researchPlans.create");
        expect(draft.plan.currentVersion).toMatchObject({ status: "draft", plannerSource: "deterministic" });
        const [version] = await db.select({ planJson: s.researchPlanVersions.planJson }).from(s.researchPlanVersions)
          .where(eq(s.researchPlanVersions.publicId, draft.plan.currentVersion.id));
        expect(Boolean(version)).toBe(true);
        const plan = validateResearchPlan(version!.planJson);
        expect(plan.plan.budget.maxTokens).toBe(163_000);
        expect(plan.topologicalOrder).toEqual(["retrieve", "analyze", "draft", "review"]);
        const approval = page.getByLabel("研究计划审批", { exact: true });
        const approving = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.decide"));
        await approval.getByRole("button", { name: "批准并锁定 v1", exact: true }).click();
        expect((await readExportResponse<PlanView>(await approving, "researchPlans.decide")).plan.currentVersion)
          .toMatchObject({ status: "approved", contentHash: plan.contentHash });
        const start = approval.getByRole("button", { name: "按 v1 启动（未绑定上下文包）", exact: true });
        await expect(start).toBeDisabled();
        const consent = approval.getByRole("checkbox", { name: /^同意将本任务的冻结文稿、资料和节点结果发送至模型/ });
        await expect(consent).not.toBeChecked();
        await consent.check();
        const starting = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.startRun"));
        await start.click();
        runId = (await readExportResponse<{ run: RunView }>(await starting, "researchPlans.startRun")).run.id;

        const current = page.getByLabel("当前任务", { exact: true });
        const panel = current.getByLabel("模型调用与人工对账", { exact: true });
        await expect(current.getByRole("heading", { name: "未完成", exact: true })).toBeVisible({ timeout: 30_000 });
        const failed = await status();
        expect(failed).toMatchObject({ status: "failed", currentStep: 1, researchBudget: { mode: "model", unknownCalls: 1 } });
        expect(failed.planNodes.find((node) => node.key === "analyze")).toMatchObject({ status: "failed", attempt: 1, outputHash: null });
        const [run] = await db.select({ id: s.agentRuns.id, state: s.agentRuns.state }).from(s.agentRuns).where(eq(s.agentRuns.publicId, runId));
        expect(Boolean(run)).toBe(true);
        expect(run!.state).toMatchObject({ researchExecution: { config: {
          timeoutMs: 2000, inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000
        } } });
        const persistedRun = async () => (await db.select({
          status: s.agentRuns.status, version: s.agentRuns.version, currentStep: s.agentRuns.currentStep,
          leaseOwner: s.agentRuns.leaseOwner, leaseExpiresAt: s.agentRuns.leaseExpiresAt,
          answer: s.agentRuns.answer, completedAt: s.agentRuns.completedAt,
          terminationReason: s.agentRuns.terminationReason, errorCategory: s.agentRuns.errorCategory
        }).from(s.agentRuns).where(eq(s.agentRuns.id, run!.id)))[0]!;
        const calls = () => db.select({
          id: s.agentRunSteps.id, status: s.agentRunSteps.status, args: s.agentRunSteps.args,
          result: s.agentRunSteps.result, startedAt: s.agentRunSteps.startedAt, latencyMs: s.agentRunSteps.latencyMs
        }).from(s.agentRunSteps).where(and(eq(s.agentRunSteps.runId, run!.id), eq(s.agentRunSteps.kind, "research_model")))
          .orderBy(asc(s.agentRunSteps.id));
        const persistedNodes = () => db.select({
          id: s.researchPlanNodeRuns.id, status: s.researchPlanNodeRuns.status, version: s.researchPlanNodeRuns.version,
          attempt: s.researchPlanNodeRuns.attempt, outputHash: s.researchPlanNodeRuns.outputHash,
          executionInputHash: s.researchPlanNodeRuns.executionInputHash
        }).from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, run!.id)).orderBy(asc(s.researchPlanNodeRuns.id));
        const failedNodes = await persistedNodes();
        const unknown = await calls();
        expect(unknown).toHaveLength(1);
        expect(unknown[0]!.result).toEqual({ schemaVersion: 1, accounting: "unknown" });
        expect(unknown[0]!.status).toBe("failed");
        const callArgs = unknown[0]!.args as CallArgs;
        expect(callArgs).toMatchObject({ nodeKey: "analyze", reservedWallTimeMs: 2000 });
        expect(failed.researchBudget).toMatchObject({ ...callArgs.reserved, unknownCalls: 1 });
        await expectBudget(page, current, callArgs.reserved, 1);
        const afterFailure = { calls: 1, failures: 1, successes: 0, analyze: 1, draft: 0, review: 0, outline: 0 };
        expect(await fixtureCounts(decision)).toEqual(afterFailure);
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);

        // Include the server's MySQL DATETIME truncation allowance, then refresh the real query.
        await expect.poll(() => Date.now() >= unknown[0]!.startedAt.getTime() + callArgs.reservedWallTimeMs + 1000, {
          timeout: 6000, intervals: [100, 200, 300]
        }).toBe(true);
        await expect.poll(async () => (await listCalls()).items[0]?.canReconcile, { timeout: 5000 }).toBe(true);
        await panel.getByRole("button", { name: "刷新调用记录", exact: true }).click();
        const callRow = panel.getByRole("listitem", { name: `模型调用 ${unknown[0]!.id}`, exact: true });
        await expect(callRow).toContainText("待核对");
        const beforeAccounting = await persistedRun();
        expect(beforeAccounting).toMatchObject({ status: "failed", leaseOwner: null, leaseExpiresAt: null });
        await callRow.getByRole("button", { name: "人工对账", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "人工核对模型调用", exact: true });
        const submit = dialog.getByRole("button", { name: "确认人工记账", exact: true });
        await expect(submit).toBeDisabled();
        const receipt: Usage = { inputTokens: 31, outputTokens: 7, reasoningTokens: 0, costMicros: 45 };
        const charged: Usage = decision === "receipt" ? receipt : { ...callArgs.reserved, reasoningTokens: 0 };
        if (decision === "receipt") {
          await dialog.getByRole("radio", { name: "按已核对回执记账", exact: true }).check();
          for (const [label, value] of [["输入 token", "31"], ["输出 token", "7"], ["推理 token", "0"], ["费用（微单位，整数）", "45"]]) {
            await dialog.getByLabel(label!, { exact: true }).fill(value!);
          }
        } else {
          await expect(dialog.getByRole("radio", { name: "保留预留全额", exact: true })).toBeChecked();
          await expect(dialog.getByLabel("输入 token", { exact: true })).toHaveCount(0);
        }
        const reference = `Synthetic loopback ${decision} reference`;
        await dialog.getByLabel("账单或工单定位说明", { exact: false }).fill(reference);
        await dialog.getByRole("checkbox", { name: /^我已核对本次调用与记账依据/ }).check();
        await expect(submit).toBeEnabled();
        await expectNoOverflow(page, dialog);
        await dialog.screenshot({
          path: testInfo.outputPath(`reconciliation-before-${viewport.width}.png`), animations: "disabled",
          mask: [dialog.locator(".research-model-calls__identity"), dialog.getByLabel("账单或工单定位说明", { exact: false })],
          maskColor: "#737373"
        });
        const reconciling = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.reconcileModelCall"));
        await submit.click();
        const reconciled = await readExportResponse<{ run: { status: string; version: number }; idempotent: boolean }>(
          await reconciling, "agentRuns.reconcileModelCall"
        );
        expect(reconciled).toMatchObject({ run: { status: "failed", version: beforeAccounting.version + 1 }, idempotent: false });
        await expect(dialog).toHaveCount(0);
        await expect(callRow).toContainText("人工已记账");
        const chargedLine = callRow.locator(".research-model-calls__amount").filter({ hasText: "已记账" });
        await expect(chargedLine).toContainText(`输入 ${charged.inputTokens.toLocaleString("zh-CN")}`);
        await expect(chargedLine).toContainText(`输出 ${charged.outputTokens.toLocaleString("zh-CN")}`);
        await expect(chargedLine).toContainText("推理 0");
        await expect(chargedLine).toContainText(`费用 ${charged.costMicros.toLocaleString("zh-CN")} 微单位`);
        await expect(current.getByRole("heading", { name: "未完成", exact: true })).toBeVisible();
        await expectBudget(page, current, charged);
        const accounted = await calls();
        expect(accounted).toHaveLength(1);
        expect(accounted.filter((call) => (call.result as CallResult).accounting === "unknown")).toHaveLength(0);
        expect(accounted[0]).toMatchObject({ id: unknown[0]!.id, status: "failed", latencyMs: 2000 });
        expect(accounted[0]!.args).toEqual(unknown[0]!.args);
        const accounting = accounted[0]!.result as CallResult;
        expect(accounting).toMatchObject({ schemaVersion: 2, accounting: "reconciled", usage: charged, reconciliation: {
          decision, actorId: actor.id, referenceHash: digest(JSON.stringify(reference))
        } });
        expect(accounting.reconciliation?.requestHash).toMatch(/^[a-f0-9]{64}$/);
        expect(Number.isFinite(Date.parse(accounting.reconciliation!.confirmedAt))).toBe(true);
        expect(await persistedRun()).toEqual({ ...beforeAccounting, version: beforeAccounting.version + 1 });
        const afterAccounting = await status();
        expect(afterAccounting.researchBudget).toMatchObject({
          inputTokens: charged.inputTokens, outputTokens: charged.outputTokens, costMicros: charged.costMicros, unknownCalls: 0
        });
        expect(await persistedNodes()).toEqual(failedNodes);
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        expect(await fixtureCounts(decision)).toEqual(afterFailure);

        await page.reload();
        await expect(current.getByRole("heading", { name: "未完成", exact: true })).toBeVisible();
        await expect(callRow).toContainText("人工已记账");
        await expect(callRow).toContainText(decision === "receipt" ? "按已核对回执记账" : "保留预留全额");
        await expect(callRow.getByRole("button", { name: "人工对账", exact: true })).toHaveCount(0);
        await expectBudget(page, current, charged);
        expect((await calls())[0]).toEqual(accounted[0]);
        expect(await fixtureCounts(decision)).toEqual(afterFailure);
        const analyze = afterAccounting.planNodes.find((node) => node.key === "analyze")!;
        const execution = current.getByLabel("计划节点执行", { exact: true });
        await execution.getByRole("listitem").filter({ hasText: analyze.title })
          .getByRole("button", { name: "从此节点重试", exact: true }).click();
        const retryDialog = page.getByRole("alertdialog", { name: "从指定节点重新执行", exact: true });
        const retrying = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.retryFromNode"));
        await retryDialog.getByRole("button", { name: "确认重跑目标与下游", exact: true }).click();
        await readExportResponse(await retrying, "agentRuns.retryFromNode");
        await expect.poll(async () => (await status()).status, { timeout: 30_000 }).toBe("waiting_for_user");
        await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 30_000 });
        const waiting = await status();
        expect(waiting).toMatchObject({ status: "waiting_for_user", currentStep: 3 });
        expect(waiting.planNodes.map((node) => [node.key, node.status, node.attempt])).toEqual([
          ["retrieve", "succeeded", 1], ["analyze", "succeeded", 2], ["draft", "succeeded", 1], ["review", "waiting_for_user", 0]
        ]);
        expect(waiting.researchBudget).toMatchObject({
          inputTokens: charged.inputTokens + 62, outputTokens: charged.outputTokens + 14,
          costMicros: charged.costMicros + 90, unknownCalls: 0
        });
        expect(await fixtureCounts(decision)).toEqual({ calls: 3, failures: 1, successes: 2, analyze: 2, draft: 1, review: 0, outline: 0 });
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        const gate = current.getByLabel("节点人工确认", { exact: true });
        await expect(gate).toContainText(fixtureText("draft"));
        const deciding = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.decideNode"));
        await gate.getByRole("button", { name: "批准并继续复核", exact: true }).click();
        await readExportResponse(await deciding, "agentRuns.decideNode");
        await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 30_000 });
        const completed = await status();
        const total = { inputTokens: charged.inputTokens + 93, outputTokens: charged.outputTokens + 21, costMicros: charged.costMicros + 135 };
        expect(completed).toMatchObject({ status: "completed", currentStep: 4, researchBudget: { ...total, unknownCalls: 0 } });
        expect(completed.planNodes.map((node) => [node.key, node.status, node.attempt])).toEqual([
          ["retrieve", "succeeded", 1], ["analyze", "succeeded", 2], ["draft", "succeeded", 1], ["review", "succeeded", 1]
        ]);
        expect(completed.planNodes.find((node) => node.key === "analyze")).toMatchObject({
          usedInputTokens: charged.inputTokens + 31, usedOutputTokens: charged.outputTokens + 7, usedCostMicros: charged.costMicros + 45
        });
        expect(digest(completed.answer ?? "")).toBe(digest(fixtureText("review")));
        const settled = await calls();
        expect(settled.map((call) => (call.args as CallArgs).nodeKey)).toEqual(["analyze", "analyze", "draft", "review"]);
        expect(settled[0]).toEqual(accounted[0]);
        for (const call of settled.slice(1)) {
          expect(call).toMatchObject({ status: "completed", result: { schemaVersion: 1, accounting: "verified", usage: receipt } });
        }
        const dbTotal = settled.reduce((sum, call) => {
          const result = call.result as CallResult;
          expect(result.accounting).not.toBe("unknown");
          return { inputTokens: sum.inputTokens + result.usage!.inputTokens,
            outputTokens: sum.outputTokens + result.usage!.outputTokens, costMicros: sum.costMicros + result.usage!.costMicros };
        }, { inputTokens: 0, outputTokens: 0, costMicros: 0 });
        expect(dbTotal).toEqual(total);
        const counts = { calls: 4, failures: 1, successes: 3, analyze: 2, draft: 1, review: 1, outline: 0 };
        expect(await fixtureCounts(decision)).toEqual(counts);
        await page.reload();
        await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible();
        await expectBudget(page, current, total);
        await expect(callRow).toContainText("人工已记账");
        await expect(callRow).toContainText(decision === "receipt" ? "按已核对回执记账" : "保留预留全额");
        await expect(panel.getByRole("listitem")).toHaveCount(4);
        const persistedCalls = await listCalls();
        expect(persistedCalls.items.map((call) => call.accounting)).toEqual(["reconciled", "verified", "verified", "verified"]);
        expect(persistedCalls.items[0]).toMatchObject({ id: unknown[0]!.id, usage: charged, canReconcile: false,
          reconciliation: { decision, confirmedAt: accounting.reconciliation!.confirmedAt } });
        expect(await calls()).toEqual(settled);
        expect((await status()).researchBudget).toMatchObject({ ...total, unknownCalls: 0 });
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        expect(await fixtureCounts(decision)).toEqual(counts);
        await expectNoOverflow(page, panel);
        // Capture only the accounting panel; mask internal call IDs, alias, timestamps and metadata.
        await panel.screenshot({
          path: testInfo.outputPath(`reconciliation-after-${viewport.width}.png`), animations: "disabled",
          style: ".topbar { visibility: hidden !important; }",
          mask: [panel.locator(".research-model-calls__meta"), panel.locator(".research-model-calls__row > b")],
          maskColor: "#737373"
        });
        expect(externalRequests).toBe(0);
        expect(pageErrorCount).toBe(0);
        testInfo.annotations.push({ type: "reconciliation-summary", description: JSON.stringify({
          decision, width: viewport.width, calls: counts.calls, ...total, unknownCalls: 0
        }) });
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
