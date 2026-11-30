import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { validateResearchPlan, type ResearchPlan } from "../../backend/src/lib/research-plan-contract.js";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  exportViewports, openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount, type ExportDatabase
} from "./helpers/export-loop.js";

// Discovery never imports the backend env/client or opens MySQL. The coordinator must hand over
// the migrated fixture before the dedicated runner may start its own loopback API/frontend.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.E2E_RESEARCH_GLOBAL_REPLAN !== "1" || process.env.E2E_MYSQL_3307_HANDED_OVER !== "1",
  "Wait for explicit coordinator handover of 3307, then use the dedicated global replan runner.");
test.describe.configure({ retries: 0 });
test.use({
  baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off", actionTimeout: 10_000, navigationTimeout: 20_000
});

const CONSTRAINT = "Preserve conflicting evidence in every step. Explicitly identify every unsupported conclusion.";
const NODE_KEYS = ["retrieve", "analyze", "draft", "review"];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const terminal = ["completed", "failed", "cancelled", "partial"];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type DbNode = ExportDatabase["schema"]["researchPlanNodeRuns"]["$inferSelect"];
type PlanView = { plan: { id: string; version: number; currentVersion: {
  id: string; contentHash: string; versionNo: number; status: string; plannerSource: string; plan: ResearchPlan
} } };
type RunView = {
  id: string; version: number; status: string; currentStep: number; toolCallCount: number; answer: string | null;
  researchContext: { projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: number | null;
    planVersionId: number; planVersionPublicId: string; planContentHash: string };
  researchBudget: { mode: string; inputTokens: number; outputTokens: number; costMicros: number;
    unknownCalls: number; maxTokens: number; maxCostMicros: number };
  planNodes: Array<{ id: string; key: string; title: string; status: string; attempt: number; version: number;
    outputHash: string | null; reused: boolean; approvalContext: null | {
      nodeTitle: string; nodeKind: string; approvalHash: string;
      inputs: Array<{ nodeKey: string; title: string; outputHash: string; preview: string }>;
      frozenInput: { revisionId: number; sourceSnapshotCount: number }
    } }>;
};
type Preview = { id: string; version: number; status: string; scope: "plan" | "node";
  targetNodeKey: string | null; constraint: string; constraintHash: string; previewHash: string;
  basePlanVersion: { id: string; hash: string }; candidatePlanVersion: { id: string; hash: string };
  nodes: Array<{ nodeId: string; nodeKey: string; title: string; action: string; direct: boolean }> };
type SafeSummary = ReturnType<typeof newSummary>;
function newSummary(width: number) {
  return { width, completedRuns: 0, globalPreviews: 0, rejectedCandidates: 0, approvedCandidates: 0,
    rerunNodes: 0, reviewApprovals: 0, pauseCommands: 0, resumeCommands: 0, modelCalls: 0,
    inputTokens: 0, outputTokens: 0, costMicros: 0, externalRequests: 0, pageErrors: 0,
    fixtureCleaned: false, previewPersisted: false, rejectionPreservedBinding: false,
    oldOutputsPreserved: false, oldPlanPreserved: false, attemptsInherited: false,
    budgetPreserved: false, manuscriptUnchanged: false, explicitResume: false };
}

// Used only to stop this test's private run during teardown, never to drive the UI workflow.
async function cancelPrivateRun(page: Page, id: string) {
  const reply = await page.evaluate(async ({ origin, id }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${origin}/trpc/agentRuns.cancel`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
      body: JSON.stringify({ id })
    });
    const body = await response.json();
    return { status: response.status, ok: Boolean(body.result) && !body.error };
  }, { origin: EXPORT_API_ORIGIN, id });
  expect(reply).toEqual({ status: 200, ok: true });
}

async function manuscriptFingerprint(database: ExportDatabase, manuscriptId: number) {
  const { db, schema: s } = database;
  const [head] = await db.select({ version: s.researchManuscripts.version, revisionId: s.researchManuscripts.currentRevisionId })
    .from(s.researchManuscripts).where(eq(s.researchManuscripts.id, manuscriptId));
  const revisions = await db.select().from(s.manuscriptRevisions)
    .where(eq(s.manuscriptRevisions.manuscriptId, manuscriptId)).orderBy(asc(s.manuscriptRevisions.id));
  const sections = await db.select().from(s.manuscriptSections)
    .where(eq(s.manuscriptSections.manuscriptId, manuscriptId)).orderBy(asc(s.manuscriptSections.id));
  return { head, revisions, sections: sections.map(({ content, ...row }) => ({ ...row, actualHash: digest(content) })) };
}

function nodeLedger(node: DbNode) {
  return { attempt: node.attempt, maxAttempts: node.maxAttempts, maxTokens: node.maxTokens,
    maxCostMicros: node.maxCostMicros, maxWallTimeMs: node.maxWallTimeMs, maxToolCalls: node.maxToolCalls,
    usedInputTokens: node.usedInputTokens, usedOutputTokens: node.usedOutputTokens,
    usedReasoningTokens: node.usedReasoningTokens, usedCostMicros: node.usedCostMicros,
    activeWallTimeMs: node.activeWallTimeMs, usedToolCalls: node.usedToolCalls };
}

function immutableNode(node: DbNode) {
  // Supersession may change status, waiting state and row version, but never this execution record.
  return { id: node.id, publicId: node.publicId, planVersionId: node.planVersionId, nodeKey: node.nodeKey,
    nodeSpecHash: node.nodeSpecHash, executionBasisHash: node.executionBasisHash,
    executionInputHash: node.executionInputHash, checkpointVersion: node.checkpointVersion, checkpoint: node.checkpoint,
    outputKind: node.outputKind, outputContentHash: node.outputContent === null ? null : digest(node.outputContent),
    outputHash: node.outputHash, outputArtifactType: node.outputArtifactType, outputArtifactId: node.outputArtifactId,
    startedAt: node.startedAt, completedAt: node.completedAt, createdAt: node.createdAt, ledger: nodeLedger(node) };
}

async function expectFits(page: Page, surface: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect(surface).toBeVisible();
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth))
    .toBeLessThanOrEqual(1);
  expect(await surface.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
  }), "The current interaction must fit the desktop or touch viewport").toBe(true);
}

async function captureSurface(page: Page, surface: Locator, testInfo: TestInfo, name: string) {
  await expectFits(page, surface);
  // Only small, named surfaces are captured. CSS redaction follows elements during screenshot
  // scrolling, unlike coordinate masks. Constraint, instructions, upstream text and IDs stay private.
  const privateRegions = [
    surface.locator('code, input, textarea, [aria-label="约束原文"], [aria-label="节点人工确认"]'),
    surface.getByText(/^RUN [a-f0-9-]{36}$/), surface.getByText(/^阶段：|^创建于 /)
  ];
  try {
    for (const region of privateRegions) await region.evaluateAll(elements => {
      for (const element of elements) element.setAttribute("data-e2e-global-redaction", "");
    });
    await surface.screenshot({ path: testInfo.outputPath(name), animations: "disabled",
      style: ".topbar, [data-e2e-global-redaction], [data-e2e-global-redaction] * { visibility: hidden !important; }" });
  } finally {
    await surface.locator("[data-e2e-global-redaction]").evaluateAll(elements => {
      for (const element of elements) element.removeAttribute("data-e2e-global-redaction");
    });
  }
}

async function cleanup(database: ExportDatabase, accounts: ExportAccount[]) {
  if (!accounts.length) return;
  const { db, schema: s } = database;
  const accountIds = accounts.map(account => account.id);
  // Ownership discovery also catches objects whose UI creation response was not captured.
  const projects = await db.select({ id: s.researchProjects.id }).from(s.researchProjects)
    .where(inArray(s.researchProjects.ownerId, accountIds));
  const projectIds = projects.map(project => project.id);
  const runs = await db.select({ id: s.agentRuns.id, status: s.agentRuns.status, leaseOwner: s.agentRuns.leaseOwner })
    .from(s.agentRuns).where(inArray(s.agentRuns.userId, accountIds));
  expect(runs.every(run => terminal.includes(run.status) && run.leaseOwner === null), "Private runs must be stopped before cleanup").toBe(true);
  const runIds = runs.map(run => run.id);
  await db.transaction(async tx => {
    if (runIds.length) await tx.update(s.agentRunResearchBindings).set({ outputProposalId: null })
      .where(inArray(s.agentRunResearchBindings.runId, runIds));
    if (projectIds.length) {
      await tx.delete(s.manuscriptProposalSections).where(inArray(s.manuscriptProposalSections.projectId, projectIds));
      await tx.delete(s.manuscriptProposals).where(inArray(s.manuscriptProposals.projectId, projectIds));
      await tx.delete(s.manuscriptDraftSections).where(inArray(s.manuscriptDraftSections.projectId, projectIds));
      await tx.delete(s.manuscriptDrafts).where(inArray(s.manuscriptDrafts.projectId, projectIds));
    }
    if (runIds.length) {
      await tx.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
      await tx.delete(s.agentRunReplanNodes).where(inArray(s.agentRunReplanNodes.runId, runIds));
      await tx.delete(s.agentRunReplans).where(inArray(s.agentRunReplans.runId, runIds));
      // Newest nodes precede any older rows they might reference if a reuse regression occurred.
      const nodes = await tx.select({ id: s.researchPlanNodeRuns.id }).from(s.researchPlanNodeRuns)
        .where(inArray(s.researchPlanNodeRuns.runId, runIds)).orderBy(desc(s.researchPlanNodeRuns.id));
      for (const node of nodes) await tx.delete(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.id, node.id));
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
    for (const table of [s.agentRunReplans, s.agentRunReplanNodes, s.agentRunCommands, s.researchPlanNodeRuns,
      s.researchPlanVersions, s.researchPlans, s.researchManuscripts, s.manuscriptRevisions, s.manuscriptSections,
      s.manuscriptProposals, s.manuscriptProposalSections, s.manuscriptDrafts, s.manuscriptDraftSections, s.projectMembers]) {
      expect(await db.select({ projectId: table.projectId }).from(table).where(inArray(table.projectId, projectIds))).toEqual([]);
    }
    expect(await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.id, projectIds))).toEqual([]);
  }
}

for (const viewport of exportViewports) {
  test.describe(`real global replan ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });
    let database: ExportDatabase | undefined;
    let accounts: ExportAccount[] = [];
    let summary: SafeSummary | undefined;

    test.afterEach(async ({ page }, testInfo) => {
      test.setTimeout(45_000);
      if (!database) return;
      try {
        if (accounts.length) {
          const { db, schema: s } = database;
          const runs = await db.select({ id: s.agentRuns.publicId, status: s.agentRuns.status }).from(s.agentRuns)
            .where(inArray(s.agentRuns.userId, accounts.map(account => account.id)));
          for (const run of runs) if (!terminal.includes(run.status)) await cancelPrivateRun(page, run.id);
        }
        await cleanup(database, accounts);
        if (summary) summary.fixtureCleaned = true;
      } finally {
        try { await database.pool.end(); } finally {
          if (summary) testInfo.annotations.push({ type: "global-replan-summary", description: JSON.stringify(summary) });
          database = undefined; accounts = []; summary = undefined;
        }
      }
    });

    test("global preview rejection and approval preserve history and resume every node with inherited budgets", async ({ page }, testInfo) => {
      test.setTimeout(160_000);
      expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
      expect(process.env.RESEARCH_EXECUTOR_MODE).toBe("deterministic");
      database = await openExportDatabase();
      const { db, schema: s } = database;
      const evidence = newSummary(viewport.width); summary = evidence;
      const activate = async (locator: Locator) => {
        await expect(locator).toBeEnabled();
        if (viewport.width === 390) await locator.tap();
        else await locator.click();
      };
      page.on("pageerror", () => { evidence.pageErrors += 1; });
      // This is a deny-only external network guard. Every local UI/API response is real.
      await page.context().route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
        evidence.externalRequests += 1; await route.abort("blockedbyclient");
      });
      await page.context().routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
        evidence.externalRequests += 1; socket.close();
      });
      const marker = `e2e-global-${randomUUID()}`;
      accounts = await createExportAccounts(database, marker);
      const actor = accounts.find(account => account.role === "user")!;
      await loginExportAccount(page, actor);
      await page.goto("/research");
      await page.getByLabel("项目名称", { exact: true }).fill(marker);
      const creatingProject = page.waitForResponse(response => procedureNames(response).includes("researchProjects.create"));
      await activate(page.getByRole("button", { name: "创建项目", exact: true }));
      const project = await readExportResponse<{ id: number }>(await creatingProject, "researchProjects.create");
      await expect(page).toHaveURL(`/research/${project.id}`);
      await page.getByLabel("文稿名称", { exact: true }).fill("Synthetic global constraint manuscript");
      const creatingManuscript = page.waitForResponse(response => procedureNames(response).includes("researchManuscripts.create"));
      await activate(page.getByRole("button", { name: "创建第一份文稿", exact: true }));
      const manuscript = await readExportResponse<{ id: number }>(await creatingManuscript, "researchManuscripts.create");
      const fingerprint = await manuscriptFingerprint(database, manuscript.id);
      expect(fingerprint.revisions).toHaveLength(1);
      expect(fingerprint.sections.length).toBeGreaterThan(0);
      const inputRevisionId = fingerprint.head!.revisionId!;

      await page.goto("/agent");
      await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption(String(project.id));
      await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption(String(manuscript.id));
      await expect(page.getByText(`将固定输入 revision #${inputRevisionId}`, { exact: true })).toBeVisible();
      await page.getByLabel("任务目标", { exact: true }).fill("Organize the synthetic manuscript and identify evidence gaps.");
      const creatingPlan = page.waitForResponse(response => procedureNames(response).includes("researchPlans.create"));
      await activate(page.getByRole("button", { name: "生成可审阅计划", exact: true }));
      const created = await readExportResponse<PlanView>(await creatingPlan, "researchPlans.create");
      expect(created.plan.currentVersion).toMatchObject({ status: "draft", versionNo: 1, plannerSource: "deterministic" });
      const approval = page.getByLabel("研究计划审批", { exact: true });
      const approvingPlan = page.waitForResponse(response => procedureNames(response).includes("researchPlans.decide"));
      await activate(approval.getByRole("button", { name: "批准并锁定 v1", exact: true }));
      await readExportResponse(await approvingPlan, "researchPlans.decide");
      const [baseVersion] = await db.select().from(s.researchPlanVersions)
        .where(eq(s.researchPlanVersions.publicId, created.plan.currentVersion.id));
      expect(baseVersion!.status).toBe("approved");
      const basePlan = validateResearchPlan(baseVersion!.planJson).plan;
      expect(basePlan.nodes.map(node => node.key)).toEqual(NODE_KEYS);
      expect(basePlan.nodes.filter(node => node.requiresUserApproval).map(node => node.key)).toEqual(["review"]);
      const starting = page.waitForResponse(response => procedureNames(response).includes("researchPlans.startRun"));
      await activate(approval.getByRole("button", { name: "按 v1 启动（未绑定上下文包）", exact: true }));
      const runId = (await readExportResponse<{ run: RunView }>(await starting, "researchPlans.startRun")).run.id;
      const [identity] = await db.select({ id: s.agentRuns.id }).from(s.agentRuns).where(eq(s.agentRuns.publicId, runId));
      const internalRunId = identity!.id;
      const status = async () => exportSuccess(await browserExportQuery<{ run: RunView }>(page, "agentRuns.status", { id: runId })).run;
      const nodesFor = (versionId: number) => db.select().from(s.researchPlanNodeRuns)
        .where(and(eq(s.researchPlanNodeRuns.runId, internalRunId), eq(s.researchPlanNodeRuns.planVersionId, versionId)))
        .orderBy(asc(s.researchPlanNodeRuns.ordinal));
      const binding = async () => (await db.select().from(s.agentRunResearchBindings)
        .where(eq(s.agentRunResearchBindings.runId, internalRunId)))[0]!;
      const commands = () => db.select().from(s.agentRunCommands)
        .where(eq(s.agentRunCommands.runId, internalRunId)).orderBy(asc(s.agentRunCommands.id));
      const runBudget = async () => {
        const [row] = await db.select({ activeWallTimeMs: s.agentRuns.activeWallTimeMs, state: s.agentRuns.state,
          toolCallCount: s.agentRuns.toolCallCount, maxToolCalls: s.agentRuns.maxToolCalls })
          .from(s.agentRuns).where(eq(s.agentRuns.id, internalRunId));
        return { activeWallTimeMs: row!.activeWallTimeMs, toolCallCount: row!.toolCallCount,
          maxToolCalls: row!.maxToolCalls, execution: (row!.state as Record<string, unknown>).researchExecution };
      };
      const versionById = async (id: number) => (await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, id)))[0]!;
      const current = page.getByLabel("当前任务", { exact: true });
      const execution = current.getByRole("region", { name: "计划节点执行", exact: true });
      const gate = current.getByLabel("节点人工确认", { exact: true });
      const panel = current.getByRole("region", { name: "运行中计划约束", exact: true });
      const previewFor = (preview: Preview) => panel.getByRole("listitem", { name: `影响预览 ${preview.id}`, exact: true });
      const waitAtReview = async (versionId: number, attempt: number) => {
        // Polling reads durable state; the UI must independently advance without reload/navigation.
        await expect.poll(async () => {
          const run = await status();
          return [run.status, run.researchContext.planVersionId, run.planNodes.find(node => node.key === "review")?.status];
        }, { timeout: 25_000 }).toEqual(["waiting_for_user", versionId, "waiting_for_user"]);
        await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 15_000 });
        await expect(gate.getByRole("button", { name: "批准并继续复核", exact: true })).toBeEnabled();
        const run = await status();
        expect(run.currentStep).toBe(3);
        expect(run.planNodes.map(node => [node.key, node.status, node.attempt])).toEqual([
          ["retrieve", "succeeded", attempt], ["analyze", "succeeded", attempt],
          ["draft", "succeeded", attempt], ["review", "waiting_for_user", 0]
        ]);
        const rows = await nodesFor(versionId);
        for (const node of rows.slice(0, 3)) {
          expect(Boolean(node.outputContent?.trim())).toBe(true);
          expect(node.outputHash).toMatch(HASH);
          const normalizedOutput = node.outputContent!.normalize("NFC").replace(/\s+/g, " ").trim();
          expect(digest(JSON.stringify(normalizedOutput))).toBe(node.outputHash);
        }
        const review = run.planNodes.find(node => node.key === "review")!;
        expect(review.approvalContext).toMatchObject({ nodeKind: "review", frozenInput: { revisionId: inputRevisionId, sourceSnapshotCount: 0 } });
        expect(review.approvalContext!.approvalHash).toMatch(HASH);
        expect(review.approvalContext!.inputs.map(input => input.nodeKey)).toEqual(basePlan.nodes.find(node => node.key === "review")!.dependsOn);
        for (const input of review.approvalContext!.inputs) {
          const upstream = rows.find(node => node.nodeKey === input.nodeKey)!;
          expect(input.outputHash).toBe(upstream.outputHash);
          expect(input.preview.length).toBeGreaterThan(0);
          expect(upstream.outputContent!.startsWith(input.preview)).toBe(true);
          const upstreamPreview = gate.getByLabel(`上游输入 ${input.title}`, { exact: true });
          await expect(upstreamPreview).toContainText(input.preview);
          await expect(upstreamPreview).toContainText(input.outputHash);
        }
        await expectFits(page, gate);
        return { run, rows, review };
      };

      const original = await waitAtReview(baseVersion!.id, 1);
      expect(await commands()).toHaveLength(0);
      const pausing = page.waitForResponse(response => procedureNames(response).includes("agentRuns.pause"));
      await activate(current.getByRole("button", { name: "暂停任务", exact: true }));
      await activate(page.getByRole("alertdialog", { name: "暂停科研 Agent 任务", exact: true })
        .getByRole("button", { name: "确认暂停", exact: true }));
      await readExportResponse(await pausing, "agentRuns.pause");
      evidence.pauseCommands = 1;
      await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      const paused = await status();
      const baseBinding = await binding();
      const budgetBefore = await runBudget();
      const baseNodes = await nodesFor(baseVersion!.id);
      expect(baseNodes).toEqual(original.rows);
      expect(baseNodes.slice(0, 3).reduce((total, node) => total + node.activeWallTimeMs, 0)).toBeGreaterThan(0);
      // Deterministic execution charges elapsed time to node rows; the legacy run counter can be zero.
      expect(budgetBefore.activeWallTimeMs).toBeGreaterThanOrEqual(0);
      expect(budgetBefore.execution).toMatchObject({ mode: "deterministic" });
      expect(paused.researchContext.planVersionPublicId).toBe(baseVersion!.publicId);
      expect(paused.researchContext.planVersionPublicId).toMatch(UUID);
      expect(paused.researchContext.planContentHash).toBe(baseVersion!.contentHash);
      const expectBaseUnchanged = async () => {
        expect(await binding()).toEqual(baseBinding);
        expect(await nodesFor(baseVersion!.id)).toEqual(baseNodes);
        expect(await versionById(baseVersion!.id)).toEqual(baseVersion);
        expect(await runBudget()).toEqual(budgetBefore);
        expect((await status()).researchBudget).toEqual(paused.researchBudget);
        expect(await manuscriptFingerprint(database!, manuscript.id)).toEqual(fingerprint);
      };
      if (viewport.width === 390) {
        await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
        await expect(panel.getByRole("radio", { name: "整个计划", exact: true })).toBeChecked();
        await expect(panel.getByRole("combobox", { name: /^约束目标节点/ })).toHaveCount(0);
        await activate(panel.getByRole("radio", { name: "单个节点", exact: true }));
        await expect(panel.getByRole("radio", { name: "单个节点", exact: true })).toBeChecked();
        const target = panel.getByRole("combobox", { name: /^约束目标节点/ });
        await expect(target).toBeVisible();
        await expect(target).toBeEnabled();
        const draftId = original.run.planNodes.find(node => node.key === "draft")!.id;
        expect(await target.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))).toContain(draftId);
        await target.selectOption(draftId);
        await expect(target).toHaveValue(draftId);
      }
      const propose = async () => {
        await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
        await panel.getByLabel("追加约束（最多 500 字）", { exact: true }).fill(CONSTRAINT);
        const before = await status();
        const proposing = page.waitForResponse(response => procedureNames(response).includes("agentRuns.proposeReplan"));
        await activate(panel.getByRole("button", { name: "生成影响预览", exact: true }));
        const response = await proposing;
        const input = procedureInput(response.request(), "agentRuns.proposeReplan")!;
        expect(Object.keys(input).sort()).toEqual([
          "constraint", "expectedPlanContentHash", "expectedPlanVersionId", "expectedRunVersion", "id", "requestKey", "scope"
        ]);
        expect(input).toMatchObject({ id: runId, expectedRunVersion: before.version, scope: "plan", constraint: CONSTRAINT,
          expectedPlanVersionId: before.researchContext.planVersionPublicId, expectedPlanContentHash: before.researchContext.planContentHash });
        expect(input.requestKey).toMatch(UUID);
        const preview = (await readExportResponse<{ replan: Preview }>(response, "agentRuns.proposeReplan")).replan;
        expect(preview).toMatchObject({ status: "proposed", scope: "plan", targetNodeKey: null, constraint: CONSTRAINT,
          constraintHash: digest(CONSTRAINT), basePlanVersion: { id: baseVersion!.publicId, hash: baseVersion!.contentHash } });
        expect(preview.nodes.map(node => [node.nodeKey, node.action, node.direct])).toEqual(NODE_KEYS.map(key => [key, "rerun", true]));
        expect(preview.nodes.map(node => node.nodeId)).toEqual(baseNodes.map(node => node.publicId));
        const surface = previewFor(preview);
        await expect(surface).toContainText("整个计划");
        await expect(surface.getByLabel("约束原文", { exact: true })).toHaveText(CONSTRAINT);
        for (const node of preview.nodes) await expect(surface.getByRole("listitem").filter({ hasText: node.title })).toContainText("重跑");
        await expectFits(page, surface);
        const [row] = await db.select().from(s.agentRunReplans).where(eq(s.agentRunReplans.publicId, preview.id));
        expect(row).toMatchObject({ scope: "plan", targetNodeKey: null, status: "proposed", requestKey: input.requestKey,
          basePlanVersionId: baseVersion!.id, constraintText: CONSTRAINT });
        const candidate = await versionById(row!.candidatePlanVersionId);
        expect(candidate.parentVersionId).toBe(baseVersion!.id);
        expect(candidate.planJson).toEqual({ ...basePlan, executionBasisVersion: 2, constraints: [...(basePlan.constraints ?? []), CONSTRAINT] });
        expect(candidate.contentHash).toBe(validateResearchPlan(candidate.planJson).contentHash);
        expect(candidate.contentHash).not.toBe(baseVersion!.contentHash);
        const impacts = await db.select().from(s.agentRunReplanNodes).where(eq(s.agentRunReplanNodes.replanId, row!.id))
          .orderBy(asc(s.agentRunReplanNodes.ordinal));
        expect(impacts).toHaveLength(4);
        for (const impact of impacts) {
          expect(impact).toMatchObject({ affected: true, directChanged: true, reusable: false });
          expect(impact.candidateExecutionBasisHash).not.toBe(impact.baseExecutionBasisHash);
        }
        await expectBaseUnchanged();
        evidence.globalPreviews += 1;
        return { preview, candidate, impacts, requestKey: input.requestKey };
      };
      const first = await propose();
      // The only refresh in this scenario verifies persisted preview scope and readable constraint.
      await page.reload();
      await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      await expect(previewFor(first.preview)).toContainText("整个计划");
      await expect(previewFor(first.preview).getByLabel("约束原文", { exact: true })).toHaveText(CONSTRAINT);
      const persisted = exportSuccess(await browserExportQuery<{ items: Preview[] }>(page, "agentRuns.replans", { id: runId }));
      expect(persisted.items).toEqual([first.preview]);
      await expectBaseUnchanged();
      evidence.previewPersisted = true;
      await captureSurface(page, previewFor(first.preview), testInfo, `global-preview-${viewport.width}.png`);

      const decide = async (preview: Preview, decision: "approve" | "reject") => {
        const surface = previewFor(preview);
        if (decision === "reject") {
          await expect(surface.getByRole("button", { name: "拒绝本次修订", exact: true })).toBeDisabled();
          await surface.getByLabel("决定理由（拒绝时必填，最多 500 字）", { exact: true }).fill("Synthetic candidate needs another explicit decision.");
        }
        const before = await status();
        await activate(surface.getByRole("button", { name: decision === "approve" ? "批准影响范围" : "拒绝本次修订", exact: true }));
        const dialog = page.getByRole("alertdialog", { name: decision === "approve" ? "批准计划影响范围" : "拒绝计划修订", exact: true });
        if (decision === "approve") await expect(dialog).toContainText("任务仍保持暂停");
        await expectFits(page, dialog);
        const deciding = page.waitForResponse(response => procedureNames(response).includes("agentRuns.decideReplan"));
        await activate(dialog.getByRole("button", { name: decision === "approve" ? "确认批准并切换" : "确认拒绝", exact: true }));
        const response = await deciding;
        expect(procedureInput(response.request(), "agentRuns.decideReplan")).toMatchObject({ id: runId, replanId: preview.id,
          decision, expectedRunVersion: before.version, expectedReplanVersion: preview.version, previewHash: preview.previewHash });
        const result = await readExportResponse<{ replan: Preview }>(response, "agentRuns.decideReplan");
        expect(result.replan.status).toBe(decision === "approve" ? "approved" : "rejected");
        await expect(surface).toContainText(decision === "approve" ? "已批准并切换" : "已拒绝");
        await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      };
      await decide(first.preview, "reject");
      await expectBaseUnchanged();
      const rejectedVersion = await versionById(first.candidate.id);
      expect(rejectedVersion).toMatchObject({ status: "rejected", planJson: first.candidate.planJson, contentHash: first.candidate.contentHash });
      expect(await nodesFor(first.candidate.id)).toHaveLength(0);
      evidence.rejectedCandidates = 1; evidence.rejectionPreservedBinding = true;

      const second = await propose();
      expect(second.requestKey).not.toBe(first.requestKey);
      expect(second.preview.id).not.toBe(first.preview.id);
      expect(second.candidate.id).not.toBe(first.candidate.id);
      expect(second.candidate.versionNo).toBe(first.candidate.versionNo + 1);
      await decide(second.preview, "approve");
      evidence.approvedCandidates = 1;
      const switched = await status();
      expect(switched).toMatchObject({ status: "paused", currentStep: 0,
        researchContext: { planVersionId: second.candidate.id, planVersionPublicId: second.candidate.publicId,
          planContentHash: second.candidate.contentHash, inputRevisionId } });
      const newBinding = await binding();
      expect(newBinding).toMatchObject({ planVersionId: second.candidate.id, planContentHash: second.candidate.contentHash,
        version: baseBinding.version + 1, replanCount: baseBinding.replanCount + 1,
        constraintBytes: baseBinding.constraintBytes + Buffer.byteLength(CONSTRAINT, "utf8") });
      const freshNodes = await nodesFor(second.candidate.id);
      expect(freshNodes.map(node => node.status)).toEqual(["ready", "pending", "pending", "pending"]);
      for (const [index, node] of freshNodes.entries()) {
        const old = baseNodes[index]!;
        expect(node.id).not.toBe(old.id);
        expect(node).toMatchObject({ outputContent: null, outputHash: null, reusedFromNodeRunId: null, executionInputHash: null });
        expect(node.executionBasisHash).not.toBe(old.executionBasisHash);
        expect(nodeLedger(node)).toEqual(nodeLedger(old));
      }
      evidence.attemptsInherited = true;
      expect(await runBudget()).toEqual(budgetBefore);
      expect(switched.researchBudget).toEqual(paused.researchBudget);
      const expectHistory = async () => {
        const historical = await nodesFor(baseVersion!.id);
        expect(historical.map(immutableNode)).toEqual(baseNodes.map(immutableNode));
        expect(historical.every(node => node.status === "superseded")).toBe(true);
        const oldVersion = await versionById(baseVersion!.id);
        const { status: _oldStatus, updatedAt: _oldUpdatedAt, ...oldContent } = oldVersion;
        const { status: _baseStatus, updatedAt: _baseUpdatedAt, ...baseContent } = baseVersion!;
        expect(oldContent).toEqual(baseContent);
        expect(oldVersion.status).toBe("superseded");
        expect(await versionById(first.candidate.id)).toEqual(rejectedVersion);
        expect(await manuscriptFingerprint(database!, manuscript.id)).toEqual(fingerprint);
      };
      await expectHistory();
      await expect(execution.getByLabel("复用已确认输出")).toHaveCount(0);
      await expect(execution.getByRole("listitem").filter({ hasText: basePlan.nodes[0]!.title })).toContainText("可执行");
      // Wait through a real status response and rendering before proving approval never resumed.
      await expect(panel.getByLabel("当前计划版本", { exact: true })).toHaveText("已绑定当前计划版本");
      await captureSurface(page, current.locator(":scope > header"), testInfo, `global-paused-${viewport.width}.png`);
      expect((await commands()).map(command => command.commandType)).toEqual(["pause", "replan", "replan"]);
      expect(await nodesFor(second.candidate.id)).toEqual(freshNodes);
      expect((await status()).status).toBe("paused");
      evidence.explicitResume = true;

      const resuming = page.waitForResponse(response => procedureNames(response).includes("agentRuns.resume"));
      await activate(current.getByRole("button", { name: "恢复任务", exact: true }));
      await activate(page.getByRole("alertdialog", { name: "恢复科研 Agent 任务", exact: true })
        .getByRole("button", { name: "确认恢复", exact: true }));
      await readExportResponse(await resuming, "agentRuns.resume");
      evidence.resumeCommands = 1;
      const renewed = await waitAtReview(second.candidate.id, 2);
      expect(renewed.review.id).not.toBe(original.review.id);
      expect(renewed.review.approvalContext!.approvalHash).not.toBe(original.review.approvalContext!.approvalHash);
      for (const [index, node] of renewed.rows.slice(0, 3).entries()) {
        expect(node.outputHash).not.toBe(baseNodes[index]!.outputHash);
        expect(node.executionInputHash).not.toBe(baseNodes[index]!.executionInputHash);
        expect(node.outputContent).toContain(CONSTRAINT);
      }
      await expectHistory();
      // Capture just the live status header; the upstream review text was asserted, never exported.
      await captureSurface(page, current.locator(":scope > header"), testInfo, `global-review-${viewport.width}.png`);
      const approvingReview = page.waitForResponse(response => procedureNames(response).includes("agentRuns.decideNode"));
      await activate(gate.getByRole("button", { name: "批准并继续复核", exact: true }));
      const reviewResponse = await approvingReview;
      expect(procedureInput(reviewResponse.request(), "agentRuns.decideNode")).toMatchObject({
        id: runId, nodeId: renewed.review.id, decision: "approve", expectedRunVersion: renewed.run.version,
        expectedNodeVersion: renewed.review.version, approvalHash: renewed.review.approvalContext!.approvalHash
      });
      await readExportResponse(reviewResponse, "agentRuns.decideNode");
      evidence.reviewApprovals = 1;
      await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 25_000 });
      const completed = await status();
      expect(completed).toMatchObject({ status: "completed", currentStep: 4, toolCallCount: 0 });
      expect(Boolean(completed.answer?.trim())).toBe(true);
      expect(completed.planNodes.map(node => [node.key, node.status, node.attempt, node.reused])).toEqual([
        ["retrieve", "succeeded", 2, false], ["analyze", "succeeded", 2, false],
        ["draft", "succeeded", 2, false], ["review", "succeeded", 1, false]
      ]);
      const finalNodes = await nodesFor(second.candidate.id);
      expect(finalNodes).toHaveLength(4);
      for (const [index, node] of finalNodes.entries()) {
        const old = baseNodes[index]!;
        expect(node.attempt).toBe(old.attempt + 1);
        expect(node.activeWallTimeMs).toBeGreaterThanOrEqual(old.activeWallTimeMs);
        expect(node.checkpointVersion).toBeGreaterThan(old.checkpointVersion);
        expect(node.outputContent).toContain(CONSTRAINT);
        expect(node.outputHash).toMatch(HASH);
        expect(digest(JSON.stringify(node.outputContent!.normalize("NFC").replace(/\s+/g, " ").trim()))).toBe(node.outputHash);
        expect(node.reusedFromNodeRunId).toBeNull();
        const { attempt: _attempt, activeWallTimeMs: _elapsed, ...ledger } = nodeLedger(node);
        const { attempt: _oldAttempt, activeWallTimeMs: _oldElapsed, ...oldLedger } = nodeLedger(old);
        expect(ledger).toEqual(oldLedger);
        const displayed = execution.getByRole("listitem").filter({ hasText: basePlan.nodes[index]!.title });
        await expect(displayed).toContainText("已完成");
        await expect(displayed).toContainText(`尝试 ${node.attempt}/${node.maxAttempts}`);
      }
      const budgetAfter = await runBudget();
      expect(budgetAfter.activeWallTimeMs).toBe(budgetBefore.activeWallTimeMs);
      expect(finalNodes.reduce((total, node) => total + node.activeWallTimeMs, 0))
        .toBeGreaterThan(baseNodes.reduce((total, node) => total + node.activeWallTimeMs, 0));
      expect(budgetAfter.execution).toEqual(budgetBefore.execution);
      expect(completed.researchBudget).toEqual(paused.researchBudget);
      expect(completed.researchBudget).toMatchObject({ mode: "deterministic", inputTokens: 0, outputTokens: 0, costMicros: 0, unknownCalls: 0 });
      expect(await db.select({ id: s.agentRunSteps.id }).from(s.agentRunSteps)
        .where(and(eq(s.agentRunSteps.runId, internalRunId), eq(s.agentRunSteps.kind, "research_model")))).toEqual([]);
      for (const node of [...baseNodes, ...finalNodes]) expect([node.usedInputTokens, node.usedOutputTokens, node.usedCostMicros]).toEqual([0, 0, 0]);
      const history = await commands();
      expect(history.map(command => command.commandType)).toEqual(["pause", "replan", "replan", "resume", "approve_node"]);
      expect(history.every(command => command.status === "applied" && command.actorId === actor.id)).toBe(true);
      expect(new Set(history.map(command => command.requestKey)).size).toBe(5);
      expect(history.at(-1)!.nodeRunId).toBe(finalNodes.find(node => node.nodeKey === "review")!.id);
      await expectHistory();
      expect(await nodesFor(first.candidate.id)).toHaveLength(0);
      expect(await db.select({ id: s.researchPlanNodeRuns.id }).from(s.researchPlanNodeRuns)
        .where(eq(s.researchPlanNodeRuns.runId, internalRunId))).toHaveLength(8);
      expect((await versionById(second.candidate.id)).status).toBe("approved");
      await captureSurface(page, execution, testInfo, `global-completed-${viewport.width}.png`);
      expect(evidence.externalRequests).toBe(0);
      expect(evidence.pageErrors).toBe(0);
      Object.assign(evidence, { completedRuns: 1, rerunNodes: 4, oldOutputsPreserved: true,
        oldPlanPreserved: true, budgetPreserved: true, manuscriptUnchanged: true });
    });
  });
}
