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

// Discovery cannot open MySQL or import the backend client. The flag acknowledges the
// coordinator's explicit handover; it never grants permission to take another thread's fixture.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.E2E_RESEARCH_GLOBAL_REPLACEMENT !== "1" || process.env.E2E_MYSQL_3307_HANDED_OVER !== "1"
  || process.env.E2E_API_ORIGIN !== EXPORT_API_ORIGIN,
  "Wait for the coordinator's MySQL 3307 handover, then use the dedicated replacement runner.");
test.describe.configure({ retries: 0 });
test.use({
  baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off", actionTimeout: 10_000, navigationTimeout: 20_000
});

const BEFORE = "Synthetic rule: retain only supporting evidence in every step.";
const AFTER = "Synthetic corrected rule: retain conflicting evidence and explicitly identify unsupported conclusions in every step.";
const NODE_KEYS = ["retrieve", "analyze", "draft", "review"];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const terminal = ["completed", "failed", "cancelled", "partial"];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type DbNode = ExportDatabase["schema"]["researchPlanNodeRuns"]["$inferSelect"];
type DbVersion = ExportDatabase["schema"]["researchPlanVersions"]["$inferSelect"];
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
type Preview = {
  id: string; version: number; status: string; scope: "plan" | "node"; operation: "append" | "replace";
  replaces: { replanId: string; constraintHash: string; constraint: string } | null;
  replaceable: boolean; replacementBasePlanVersion: { id: string; hash: string } | null;
  targetNodeKey: string | null; constraint: string; constraintHash: string; previewHash: string;
  basePlanVersion: { id: string; hash: string }; candidatePlanVersion: { id: string; hash: string };
  nodes: Array<{ nodeId: string | null; nodeKey: string; title: string; action: string; direct: boolean }>;
};
function newSummary(width: number) {
  return { width, completedRuns: 0, appendPreviews: 0, replacementPreviews: 0, rejectedCandidates: 0,
    approvedAppends: 0, approvedReplacements: 0, rerunNodes: 0, reviewApprovals: 0, pauseCommands: 0,
    resumeCommands: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0,
    externalRequests: 0, pageErrors: 0, refreshes: 0, completedSteps: 0, fixtureCleaned: false, previewPersisted: false,
    rejectionPreservedBinding: false, replacementPersisted: false, completedPersisted: false,
    oldTargetUnavailable: false, beforeAfterVerified: false, oldOutputsPreserved: false,
    oldPlanPreserved: false, attemptsInherited: false, budgetPreserved: false,
    manuscriptUnchanged: false, explicitResume: false, noOverflow: false };
}

async function cancelPrivateRun(page: Page, id: string) {
  // Teardown only. All acceptance mutations go through real UI controls.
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
  // Supersession can update scheduling fields, but the execution record is immutable.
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
  }), "The active surface must fit the viewport").toBe(true);
  expect(await surface.locator('button, select, input, textarea, [aria-label="纠正前约束"], [aria-label="纠正后约束"]')
    .evaluateAll(elements => elements.every(element => {
      const rect = element.getBoundingClientRect();
      return rect.width === 0 || (rect.left >= -1 && rect.right <= innerWidth + 1);
    })), "Controls and before/after text must remain inside the viewport").toBe(true);
}

async function captureSurface(page: Page, surface: Locator, info: TestInfo, name: string) {
  await expectFits(page, surface);
  // Keep before/after labels and control geometry visible; private text, user identity,
  // identifiers and hashes never leave the browser, even during locator scrolling.
  const regions = [
    surface.locator('code, input, textarea, select, [aria-label="约束原文"], [aria-label="纠正前约束"], [aria-label="纠正后约束"], [aria-label="所选约束原文"], [aria-label="节点人工确认"]'),
    surface.getByText(BEFORE, { exact: true }), surface.getByText(AFTER, { exact: true }),
    surface.getByText(/^RUN [a-f0-9-]{36}$/), surface.getByText(/^阶段：|^创建于 /)
  ];
  try {
    for (const region of regions) await region.evaluateAll(elements => {
      for (const element of elements) element.setAttribute("data-e2e-replacement-private", "");
    });
    await surface.screenshot({ path: info.outputPath(name), animations: "disabled",
      style: ".topbar, [data-e2e-replacement-private], [data-e2e-replacement-private] * { visibility: hidden !important; }" });
  } finally {
    await surface.locator("[data-e2e-replacement-private]").evaluateAll(elements => {
      for (const element of elements) element.removeAttribute("data-e2e-replacement-private");
    });
  }
}

async function cleanup(database: ExportDatabase, accounts: ExportAccount[]) {
  if (!accounts.length) return;
  const { db, schema: s } = database;
  const accountIds = accounts.map(account => account.id);
  const projects = await db.select({ id: s.researchProjects.id }).from(s.researchProjects)
    .where(inArray(s.researchProjects.ownerId, accountIds));
  const projectIds = projects.map(project => project.id);
  const runs = await db.select({ id: s.agentRuns.id, status: s.agentRuns.status, leaseOwner: s.agentRuns.leaseOwner })
    .from(s.agentRuns).where(inArray(s.agentRuns.userId, accountIds));
  expect(runs.every(run => terminal.includes(run.status) && run.leaseOwner === null)).toBe(true);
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
      // The self FK is RESTRICT. Reset all three fields atomically, scoped to this fixture's runs.
      await tx.update(s.agentRunReplans).set({ operation: "append", replacesReplanId: null, replacesConstraintHash: null })
        .where(inArray(s.agentRunReplans.runId, runIds));
      await tx.delete(s.agentRunReplans).where(inArray(s.agentRunReplans.runId, runIds));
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
  test.describe(`real global replacement ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });
    let database: ExportDatabase | undefined;
    let accounts: ExportAccount[] = [];
    let summary: ReturnType<typeof newSummary> | undefined;

    test.afterEach(async ({ page }, info) => {
      test.setTimeout(45_000);
      if (!database) return;
      try {
        if (accounts.length) {
          const { db, schema: s } = database;
          const owned = inArray(s.agentRuns.userId, accounts.map(account => account.id));
          const runs = await db.select({ id: s.agentRuns.publicId, status: s.agentRuns.status }).from(s.agentRuns).where(owned);
          for (const run of runs) if (!terminal.includes(run.status)) await cancelPrivateRun(page, run.id);
          await expect.poll(async () => (await db.select({ status: s.agentRuns.status, leaseOwner: s.agentRuns.leaseOwner })
            .from(s.agentRuns).where(owned)).every(run => terminal.includes(run.status) && run.leaseOwner === null),
          { timeout: 15_000 }).toBe(true);
        }
        await cleanup(database, accounts);
        if (summary) summary.fixtureCleaned = true;
      } finally {
        try { await database.pool.end(); } finally {
          if (summary) info.annotations.push({ type: "global-replacement-summary", description: JSON.stringify(summary) });
          database = undefined; accounts = []; summary = undefined;
        }
      }
    });

    test("replace an approved global constraint through rejection, approval, explicit resume and durable completion", async ({ page }, info) => {
      test.setTimeout(190_000);
      const evidence = newSummary(viewport.width); summary = evidence;
      const phase = (id: number) => {
        evidence.completedSteps = id - 1;
        info.annotations.push({ type: "replacement-phase", description: String(id) });
      };
      phase(1); // Private fixture and real authentication.
      expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
      expect(process.env.RESEARCH_EXECUTOR_MODE).toBe("deterministic");
      database = await openExportDatabase();
      const { db, schema: s } = database;
      const activate = async (locator: Locator) => {
        await expect(locator).toBeEnabled();
        if (viewport.width === 390) await locator.tap();
        else await locator.click();
      };
      page.on("pageerror", () => { evidence.pageErrors += 1; });
      // Deny-only guards: local UI/API responses are never fulfilled or mocked.
      await page.context().route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
        evidence.externalRequests += 1; await route.abort("blockedbyclient");
      });
      await page.context().routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
        evidence.externalRequests += 1; socket.close();
      });
      const marker = `e2e-replacement-${randomUUID()}`;
      accounts = await createExportAccounts(database, marker);
      const actor = accounts.find(account => account.role === "user")!;
      await loginExportAccount(page, actor);
      phase(2); // Project creation.
      await page.goto("/research");
      await page.getByLabel("项目名称", { exact: true }).fill(marker);
      const creatingProject = page.waitForResponse(response => procedureNames(response).includes("researchProjects.create"));
      await activate(page.getByRole("button", { name: "创建项目", exact: true }));
      const project = await readExportResponse<{ id: number }>(await creatingProject, "researchProjects.create");
      await expect(page).toHaveURL(`/research/${project.id}`);
      phase(3); // Manuscript creation and frozen input.
      await page.getByLabel("文稿名称", { exact: true }).fill("Synthetic replacement manuscript");
      const creatingManuscript = page.waitForResponse(response => procedureNames(response).includes("researchManuscripts.create"));
      await activate(page.getByRole("button", { name: "创建第一份文稿", exact: true }));
      const manuscript = await readExportResponse<{ id: number }>(await creatingManuscript, "researchManuscripts.create");
      const fingerprint = await manuscriptFingerprint(database, manuscript.id);
      expect(fingerprint.revisions).toHaveLength(1);
      expect(fingerprint.sections.length).toBeGreaterThan(0);
      const inputRevisionId = fingerprint.head!.revisionId!;
      phase(4); // Deterministic plan and approval.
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
      phase(5); // Start and arrive at the first review gate.
      const starting = page.waitForResponse(response => procedureNames(response).includes("researchPlans.startRun"));
      await activate(approval.getByRole("button", { name: "按 v1 启动（未绑定上下文包）", exact: true }));
      const runId = (await readExportResponse<{ run: RunView }>(await starting, "researchPlans.startRun")).run.id;
      const [identity] = await db.select({ id: s.agentRuns.id }).from(s.agentRuns).where(eq(s.agentRuns.publicId, runId));
      const internalRunId = identity!.id;
      const status = async () => exportSuccess(await browserExportQuery<{ run: RunView }>(page, "agentRuns.status", { id: runId })).run;
      const replans = async () => exportSuccess(await browserExportQuery<{ items: Preview[] }>(page, "agentRuns.replans", { id: runId })).items;
      const nodesFor = (versionId: number) => db.select().from(s.researchPlanNodeRuns)
        .where(and(eq(s.researchPlanNodeRuns.runId, internalRunId), eq(s.researchPlanNodeRuns.planVersionId, versionId)))
        .orderBy(asc(s.researchPlanNodeRuns.ordinal));
      const binding = async () => (await db.select().from(s.agentRunResearchBindings)
        .where(eq(s.agentRunResearchBindings.runId, internalRunId)))[0]!;
      const commands = () => db.select().from(s.agentRunCommands)
        .where(eq(s.agentRunCommands.runId, internalRunId)).orderBy(asc(s.agentRunCommands.id));
      const versionById = async (id: number) => (await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, id)))[0]!;
      const replanRow = async (id: string) => (await db.select().from(s.agentRunReplans)
        .where(and(eq(s.agentRunReplans.runId, internalRunId), eq(s.agentRunReplans.publicId, id))))[0]!;
      const runBudget = async () => {
        const [row] = await db.select({ activeWallTimeMs: s.agentRuns.activeWallTimeMs, state: s.agentRuns.state,
          toolCallCount: s.agentRuns.toolCallCount, maxToolCalls: s.agentRuns.maxToolCalls })
          .from(s.agentRuns).where(eq(s.agentRuns.id, internalRunId));
        return { activeWallTimeMs: row!.activeWallTimeMs, toolCallCount: row!.toolCallCount,
          maxToolCalls: row!.maxToolCalls, execution: (row!.state as Record<string, unknown>).researchExecution };
      };
      const current = page.getByLabel("当前任务", { exact: true });
      const execution = current.getByRole("region", { name: "计划节点执行", exact: true });
      const gate = current.getByLabel("节点人工确认", { exact: true });
      const panel = current.getByRole("region", { name: "运行中计划约束", exact: true });
      const previewFor = (preview: Preview) => panel.getByRole("listitem", { name: `影响预览 ${preview.id}`, exact: true });
      const listResponse = (replanId?: string, decidedStatus?: string) => page.waitForResponse(async response => {
        if (!procedureNames(response).includes("agentRuns.replans")
          || procedureInput(response.request(), "agentRuns.replans")?.id !== runId || response.status() !== 200) return false;
        const body = await response.json();
        const envelope = Array.isArray(body) ? body[procedureNames(response).indexOf("agentRuns.replans")] : body;
        const items = envelope?.result?.data?.items as Preview[] | undefined;
        return Array.isArray(items) && (!replanId || items.some(item => item.id === replanId && item.status === decidedStatus));
      });
      const settleList = async (pending: ReturnType<typeof listResponse>) => {
        await (await pending).finished();
        // Let the real response commit to React before a selection invalidates older list reads.
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      };
      const refreshPaused = async () => {
        const refreshed = listResponse();
        await page.reload(); evidence.refreshes += 1;
        await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
        await settleList(refreshed);
        expect((await status()).status).toBe("paused");
        await expectFits(page, panel);
      };
      const waitAtReview = async (versionId: number, attempt: number) => {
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
          expect(digest(JSON.stringify(node.outputContent!.normalize("NFC").replace(/\s+/g, " ").trim()))).toBe(node.outputHash);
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
          const displayed = gate.getByLabel(`上游输入 ${input.title}`, { exact: true });
          await expect(displayed).toContainText(input.preview);
          await expect(displayed).toContainText(input.outputHash);
        }
        await expectFits(page, gate);
        return { run, rows, review };
      };
      const original = await waitAtReview(baseVersion!.id, 1);
      expect(await commands()).toHaveLength(0);
      phase(6); // Pause and snapshot the original execution.
      const pausing = page.waitForResponse(response => procedureNames(response).includes("agentRuns.pause"));
      await activate(current.getByRole("button", { name: "暂停任务", exact: true }));
      await activate(page.getByRole("alertdialog", { name: "暂停科研 Agent 任务", exact: true })
        .getByRole("button", { name: "确认暂停", exact: true }));
      await readExportResponse(await pausing, "agentRuns.pause");
      evidence.pauseCommands = 1;
      await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      const paused = await status(), baseBinding = await binding(), budgetBefore = await runBudget();
      const baseNodes = await nodesFor(baseVersion!.id);
      expect(baseNodes).toEqual(original.rows);
      expect(baseNodes.slice(0, 3).reduce((total, node) => total + node.activeWallTimeMs, 0)).toBeGreaterThan(0);
      expect(budgetBefore.execution).toMatchObject({ mode: "deterministic" });
      const expectBudgetAndManuscript = async () => {
        expect(await runBudget()).toEqual(budgetBefore);
        expect((await status()).researchBudget).toEqual(paused.researchBudget);
        expect(await manuscriptFingerprint(database!, manuscript.id)).toEqual(fingerprint);
      };
      const expectSuperseded = async (version: DbVersion, nodes: DbNode[]) => {
        const old = await versionById(version.id);
        const { status: _status, updatedAt: _updated, ...content } = old;
        const { status: _previousStatus, updatedAt: _previousUpdated, ...previous } = version;
        expect(content).toEqual(previous);
        expect(old.status).toBe("superseded");
        const historical = await nodesFor(version.id);
        expect(historical.map(immutableNode)).toEqual(nodes.map(immutableNode));
        expect(historical.every(node => node.status === "superseded")).toBe(true);
      };
      const decide = async (preview: Preview, decision: "approve" | "reject") => {
        const surface = previewFor(preview);
        if (decision === "reject") {
          await expect(surface.getByRole("button", { name: "拒绝本次修订", exact: true })).toBeDisabled();
          await surface.getByLabel("决定理由（拒绝时必填，最多 500 字）", { exact: true }).fill("Synthetic rejection preserves the current constraint.");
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
        // Switch immediately after approval. Eligibility must arrive without a reload
        // or a test-side wait that would hide the product's in-flight list regression.
        if (decision === "approve") await activate(panel.getByRole("radio", { name: "纠正全局约束", exact: true }));
      };
      const assertBeforeAfter = async (preview: Preview) => {
        const surface = previewFor(preview);
        await expect(surface.getByRole("group", { name: "约束前后差异", exact: true })).toBeVisible();
        await expect(surface.getByLabel("纠正前约束", { exact: true })).toHaveText(BEFORE);
        await expect(surface.getByLabel("纠正后约束", { exact: true })).toHaveText(AFTER);
        await expectFits(page, surface);
      };
      const propose = async (base: DbVersion, baseRows: DbNode[], target?: Preview) => {
        const constraint = target ? AFTER : BEFORE;
        const before = await status(), beforeBinding = await binding();
        if (target) {
          await activate(panel.getByRole("radio", { name: "纠正全局约束", exact: true }));
          await expect(panel.getByRole("radio", { name: "纠正全局约束", exact: true })).toBeChecked();
          await expect(panel.getByRole("combobox", { name: /^约束目标节点/ })).toHaveCount(0);
          const select = panel.getByRole("combobox", { name: "待纠正的全局约束", exact: true });
          await expect(select.locator("option")).toHaveText(["请选择全局约束", `1. ${BEFORE.slice(0, 80)}`]);
          await select.selectOption({ label: `1. ${BEFORE.slice(0, 80)}` });
          await expect(panel.getByLabel("所选约束原文", { exact: true })).toHaveText(BEFORE);
          await panel.getByLabel("新约束（最多 500 字）", { exact: true }).fill(AFTER);
        } else {
          await activate(panel.getByRole("radio", { name: "追加约束", exact: true }));
          await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
          await panel.getByLabel("追加约束（最多 500 字）", { exact: true }).fill(BEFORE);
        }
        await expectFits(page, panel.locator("fieldset"));
        const proposing = page.waitForResponse(response => procedureNames(response).includes("agentRuns.proposeReplan"));
        await activate(panel.getByRole("button", { name: "生成影响预览", exact: true }));
        const response = await proposing;
        const input = procedureInput(response.request(), "agentRuns.proposeReplan")!;
        expect(Object.keys(input).sort()).toEqual([
          "constraint", "expectedPlanContentHash", "expectedPlanVersionId", "expectedRunVersion", "id", "requestKey", "scope",
          ...(target ? ["operation", "targetReplanId", "expectedTargetConstraintHash"] : [])
        ].sort());
        expect(input).toMatchObject({ id: runId, expectedRunVersion: before.version, scope: "plan", constraint,
          expectedPlanVersionId: base.publicId, expectedPlanContentHash: base.contentHash,
          ...(target ? { operation: "replace", targetReplanId: target.id, expectedTargetConstraintHash: target.constraintHash } : {}) });
        expect(input.requestKey).toMatch(UUID);
        const preview = (await readExportResponse<{ replan: Preview }>(response, "agentRuns.proposeReplan")).replan;
        expect(preview).toMatchObject({ status: "proposed", scope: "plan", targetNodeKey: null,
          operation: target ? "replace" : "append", constraint, constraintHash: digest(constraint), replaceable: false,
          replacementBasePlanVersion: null, basePlanVersion: { id: base.publicId, hash: base.contentHash },
          replaces: target ? { replanId: target.id, constraintHash: target.constraintHash, constraint: BEFORE } : null });
        expect(preview.nodes.map(node => [node.nodeKey, node.action, node.direct])).toEqual(NODE_KEYS.map(key => [key, "rerun", true]));
        expect(preview.nodes.map(node => node.nodeId)).toEqual(baseRows.map(node => node.publicId));
        const surface = previewFor(preview);
        await expect(surface).toContainText("整个计划");
        if (target) await assertBeforeAfter(preview);
        else await expect(surface.getByLabel("约束原文", { exact: true })).toHaveText(BEFORE);
        for (const node of preview.nodes) await expect(surface.getByRole("listitem").filter({ hasText: node.title })).toContainText("重跑");
        await expectFits(page, surface);
        const row = await replanRow(preview.id);
        expect(row).toMatchObject({ scope: "plan", operation: target ? "replace" : "append", targetNodeKey: null,
          status: "proposed", requestKey: input.requestKey, basePlanVersionId: base.id, constraintText: constraint,
          replacesReplanId: target ? (await replanRow(target.id)).id : null, replacesConstraintHash: target?.constraintHash ?? null });
        const candidate = await versionById(row.candidatePlanVersionId);
        const parsedBase = validateResearchPlan(base.planJson).plan;
        const expectedPlan = target ? { ...parsedBase, constraints: [...basePlan.constraints, AFTER] }
          : { ...parsedBase, executionBasisVersion: 2, constraints: [...parsedBase.constraints, BEFORE] };
        expect(candidate).toMatchObject({ parentVersionId: base.id, status: "draft", planJson: expectedPlan });
        expect(candidate.contentHash).toBe(validateResearchPlan(candidate.planJson).contentHash);
        expect(candidate.contentHash).not.toBe(base.contentHash);
        expect(preview.candidatePlanVersion).toEqual({ id: candidate.publicId, hash: candidate.contentHash });
        const impacts = await db.select().from(s.agentRunReplanNodes).where(eq(s.agentRunReplanNodes.replanId, row.id))
          .orderBy(asc(s.agentRunReplanNodes.ordinal));
        expect(impacts).toHaveLength(4);
        for (const impact of impacts) {
          expect(impact).toMatchObject({ affected: true, directChanged: true, reusable: false });
          expect(impact.candidateExecutionBasisHash).not.toBe(impact.baseExecutionBasisHash);
          expect(impact.candidateNodeSpecHash).toBe(impact.baseNodeSpecHash);
        }
        expect(await binding()).toEqual(beforeBinding);
        expect(await nodesFor(base.id)).toEqual(baseRows);
        expect(await versionById(base.id)).toEqual(base);
        expect((await status()).status).toBe("paused");
        await expectBudgetAndManuscript();
        if (target) evidence.replacementPreviews += 1;
        else evidence.appendPreviews += 1;
        return { preview, candidate, requestKey: input.requestKey };
      };
      const expectSwitched = async (candidate: DbVersion, previousBinding: Awaited<ReturnType<typeof binding>>, previousRows: DbNode[], text: string) => {
        const run = await status();
        expect(run).toMatchObject({ status: "paused", currentStep: 0, researchContext: { planVersionId: candidate.id,
          planVersionPublicId: candidate.publicId, planContentHash: candidate.contentHash, inputRevisionId } });
        const next = await binding();
        expect(next).toMatchObject({ planVersionId: candidate.id, planContentHash: candidate.contentHash,
          version: previousBinding.version + 1, replanCount: previousBinding.replanCount + 1,
          constraintBytes: previousBinding.constraintBytes + Buffer.byteLength(text, "utf8") });
        const fresh = await nodesFor(candidate.id);
        expect(fresh.map(node => node.status)).toEqual(["ready", "pending", "pending", "pending"]);
        for (const [index, node] of fresh.entries()) {
          expect(node.id).not.toBe(previousRows[index]!.id);
          expect(node).toMatchObject({ outputContent: null, outputHash: null, reusedFromNodeRunId: null, executionInputHash: null });
          expect(node.executionBasisHash).not.toBe(previousRows[index]!.executionBasisHash);
          expect(nodeLedger(node)).toEqual(nodeLedger(previousRows[index]!));
        }
        await expectBudgetAndManuscript();
        return { next, fresh };
      };

      phase(7); // Append and approve a real global constraint.
      const append = await propose(baseVersion!, baseNodes);
      await decide(append.preview, "approve"); evidence.approvedAppends = 1;
      const appendedVersion = await versionById(append.candidate.id);
      expect(appendedVersion.status).toBe("approved");
      const appended = await expectSwitched(appendedVersion, baseBinding, baseNodes, BEFORE);
      await expectSuperseded(baseVersion!, baseNodes);
      const [target] = await replans();
      expect(target).toMatchObject({ id: append.preview.id, status: "approved", operation: "append", replaces: null,
        replaceable: true, replacementBasePlanVersion: { id: appendedVersion.publicId, hash: appendedVersion.contentHash } });
      const appendedRecord = await replanRow(target!.id);
      const expectAppendedUnchanged = async () => {
        expect(await binding()).toEqual(appended.next);
        expect(await nodesFor(appendedVersion.id)).toEqual(appended.fresh);
        expect(await versionById(appendedVersion.id)).toEqual(appendedVersion);
        expect(await replanRow(target!.id)).toEqual(appendedRecord);
        expect((await replans()).find(item => item.id === target!.id)).toEqual(target);
        await expectSuperseded(baseVersion!, baseNodes);
        await expectBudgetAndManuscript();
      };
      phase(8); // First correction preview and persistence.
      const rejected = await propose(appendedVersion, appended.fresh, target);
      await refreshPaused();
      expect((await replans()).find(item => item.id === rejected.preview.id)).toEqual(rejected.preview);
      await assertBeforeAfter(rejected.preview);
      await expectAppendedUnchanged(); evidence.previewPersisted = true; evidence.beforeAfterVerified = true;
      await captureSurface(page, previewFor(rejected.preview), info, `replacement-preview-${viewport.width}.png`);
      phase(9); // Rejection preserves the current binding and history.
      await decide(rejected.preview, "reject"); evidence.rejectedCandidates = 1;
      const rejectedVersion = await versionById(rejected.candidate.id);
      const rejectedRecord = await replanRow(rejected.preview.id);
      expect(rejectedVersion).toMatchObject({ status: "rejected", contentHash: rejected.candidate.contentHash, planJson: rejected.candidate.planJson });
      expect(rejectedRecord.status).toBe("rejected");
      expect(await nodesFor(rejectedVersion.id)).toHaveLength(0);
      await refreshPaused();
      await expect(previewFor(rejected.preview)).toContainText("已拒绝");
      await assertBeforeAfter(rejected.preview);
      await expectAppendedUnchanged(); evidence.rejectionPreservedBinding = true;

      phase(10); // A fresh correction proposal.
      const replacement = await propose(appendedVersion, appended.fresh, target);
      expect(replacement.requestKey).not.toBe(rejected.requestKey);
      expect(replacement.preview.id).not.toBe(rejected.preview.id);
      expect(replacement.candidate.id).not.toBe(rejected.candidate.id);
      expect(replacement.candidate.versionNo).toBe(rejected.candidate.versionNo + 1);
      phase(11); // Approve, remain paused, retire the old target, then verify persistence.
      await decide(replacement.preview, "approve"); evidence.approvedReplacements = 1;
      const correctedVersion = await versionById(replacement.candidate.id);
      expect(correctedVersion.status).toBe("approved");
      const corrected = await expectSwitched(correctedVersion, appended.next, appended.fresh, AFTER);
      evidence.attemptsInherited = true;
      const expectHistory = async () => {
        await expectSuperseded(baseVersion!, baseNodes);
        await expectSuperseded(appendedVersion, appended.fresh);
        expect(await versionById(rejectedVersion.id)).toEqual(rejectedVersion);
        expect(await replanRow(target!.id)).toEqual(appendedRecord);
        expect(await replanRow(rejected.preview.id)).toEqual(rejectedRecord);
        expect(await manuscriptFingerprint(database!, manuscript.id)).toEqual(fingerprint);
        expect(await nodesFor(rejectedVersion.id)).toHaveLength(0);
      };
      const expectOnlyCurrentTarget = async () => {
        const items = await replans();
        expect(items).toHaveLength(3);
        expect(items.filter(item => item.replaceable).map(item => item.id)).toEqual([replacement.preview.id]);
        expect(items.find(item => item.id === target!.id)).toMatchObject({ replaceable: false, replacementBasePlanVersion: null });
        expect(items.find(item => item.id === replacement.preview.id)).toMatchObject({ status: "approved", operation: "replace",
          replaces: { replanId: target!.id, constraintHash: digest(BEFORE), constraint: BEFORE }, constraint: AFTER,
          replacementBasePlanVersion: { id: correctedVersion.publicId, hash: correctedVersion.contentHash } });
        await activate(panel.getByRole("radio", { name: "纠正全局约束", exact: true }));
        const select = panel.getByRole("combobox", { name: "待纠正的全局约束", exact: true });
        await expect(select.locator("option")).toHaveText(["请选择全局约束", `1. ${AFTER.slice(0, 80)}`]);
        await expect(select.locator("option").filter({ hasText: BEFORE })).toHaveCount(0);
        await select.selectOption({ label: `1. ${AFTER.slice(0, 80)}` });
        await expect(panel.getByLabel("所选约束原文", { exact: true })).toHaveText(AFTER);
        await expect(panel.getByLabel("新约束（最多 500 字）", { exact: true })).toHaveValue("");
        await expect(panel.getByRole("button", { name: "生成影响预览", exact: true })).toBeDisabled();
        await expectFits(page, panel.locator("fieldset"));
      };
      await expectOnlyCurrentTarget();
      await refreshPaused();
      await expectOnlyCurrentTarget();
      await assertBeforeAfter(replacement.preview);
      expect(await binding()).toEqual(corrected.next);
      expect(await nodesFor(correctedVersion.id)).toEqual(corrected.fresh);
      expect((await commands()).map(command => command.commandType)).toEqual(["pause", "replan", "replan", "replan"]);
      await expectHistory(); await expectBudgetAndManuscript();
      evidence.oldTargetUnavailable = true; evidence.replacementPersisted = true; evidence.explicitResume = true;
      await captureSurface(page, current.locator(":scope > header"), info, `replacement-paused-${viewport.width}.png`);

      phase(12); // Explicit resume and a new review gate.
      const resuming = page.waitForResponse(response => procedureNames(response).includes("agentRuns.resume"));
      await activate(current.getByRole("button", { name: "恢复任务", exact: true }));
      const resumeDialog = page.getByRole("alertdialog", { name: "恢复科研 Agent 任务", exact: true });
      await expectFits(page, resumeDialog);
      await activate(resumeDialog.getByRole("button", { name: "确认恢复", exact: true }));
      await readExportResponse(await resuming, "agentRuns.resume"); evidence.resumeCommands = 1;
      const renewed = await waitAtReview(correctedVersion.id, 2);
      expect(renewed.review.id).not.toBe(original.review.id);
      expect(renewed.review.approvalContext!.approvalHash).not.toBe(original.review.approvalContext!.approvalHash);
      for (const [index, node] of renewed.rows.slice(0, 3).entries()) {
        expect(node.outputHash).not.toBe(baseNodes[index]!.outputHash);
        expect(node.executionInputHash).not.toBe(baseNodes[index]!.executionInputHash);
        expect(node.outputContent).toContain(AFTER);
        expect(node.outputContent).not.toContain(BEFORE);
      }
      await expectHistory();
      await captureSurface(page, current.locator(":scope > header"), info, `replacement-review-${viewport.width}.png`);
      phase(13); // Human review approval and completed execution history.
      const approvingReview = page.waitForResponse(response => procedureNames(response).includes("agentRuns.decideNode"));
      await activate(gate.getByRole("button", { name: "批准并继续复核", exact: true }));
      const reviewResponse = await approvingReview;
      expect(procedureInput(reviewResponse.request(), "agentRuns.decideNode")).toMatchObject({
        id: runId, nodeId: renewed.review.id, decision: "approve", expectedRunVersion: renewed.run.version,
        expectedNodeVersion: renewed.review.version, approvalHash: renewed.review.approvalContext!.approvalHash
      });
      await readExportResponse(reviewResponse, "agentRuns.decideNode"); evidence.reviewApprovals = 1;
      await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 25_000 });
      const completed = await status();
      expect(completed).toMatchObject({ status: "completed", currentStep: 4, toolCallCount: 0 });
      expect(Boolean(completed.answer?.trim())).toBe(true);
      expect(completed.planNodes.map(node => [node.key, node.status, node.attempt, node.reused])).toEqual([
        ["retrieve", "succeeded", 2, false], ["analyze", "succeeded", 2, false],
        ["draft", "succeeded", 2, false], ["review", "succeeded", 1, false]
      ]);
      const finalNodes = await nodesFor(correctedVersion.id);
      for (const [index, node] of finalNodes.entries()) {
        const old = baseNodes[index]!;
        expect(node.attempt).toBe(old.attempt + 1);
        expect(node.activeWallTimeMs).toBeGreaterThanOrEqual(old.activeWallTimeMs);
        expect(node.checkpointVersion).toBeGreaterThan(corrected.fresh[index]!.checkpointVersion);
        expect(node.outputContent).toContain(AFTER);
        expect(node.outputContent).not.toContain(BEFORE);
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
      expect(finalNodes).toHaveLength(4);
      expect(finalNodes.reduce((total, node) => total + node.activeWallTimeMs, 0))
        .toBeGreaterThan(baseNodes.reduce((total, node) => total + node.activeWallTimeMs, 0));
      await expectBudgetAndManuscript();
      expect(completed.researchBudget).toMatchObject({ mode: "deterministic", inputTokens: 0, outputTokens: 0, costMicros: 0, unknownCalls: 0 });
      const modelSteps = await db.select({ id: s.agentRunSteps.id }).from(s.agentRunSteps)
        .where(and(eq(s.agentRunSteps.runId, internalRunId), eq(s.agentRunSteps.kind, "research_model")));
      evidence.modelCalls = modelSteps.length;
      evidence.inputTokens = completed.researchBudget.inputTokens;
      evidence.outputTokens = completed.researchBudget.outputTokens;
      evidence.costMicros = completed.researchBudget.costMicros;
      expect(evidence.modelCalls).toBe(0);
      for (const node of [...baseNodes, ...appended.fresh, ...finalNodes]) {
        expect([node.usedInputTokens, node.usedOutputTokens, node.usedReasoningTokens, node.usedCostMicros, node.usedToolCalls]).toEqual([0, 0, 0, 0, 0]);
      }
      const history = await commands();
      expect(history.map(command => command.commandType)).toEqual(["pause", "replan", "replan", "replan", "resume", "approve_node"]);
      expect(history.every(command => command.status === "applied" && command.actorId === actor.id)).toBe(true);
      expect(new Set(history.map(command => command.requestKey)).size).toBe(6);
      expect(history.at(-1)!.nodeRunId).toBe(finalNodes.find(node => node.nodeKey === "review")!.id);
      expect(await db.select({ id: s.researchPlanNodeRuns.id }).from(s.researchPlanNodeRuns)
        .where(eq(s.researchPlanNodeRuns.runId, internalRunId))).toHaveLength(12);
      const finalReplans = await replans();
      expect(finalReplans.map(item => [item.operation, item.status, item.replaceable, item.replacementBasePlanVersion]))
        .toEqual([["append", "approved", false, null], ["replace", "rejected", false, null], ["replace", "approved", false, null]]);
      const finalBinding = await binding();
      phase(14); // Completed persistence and final redacted evidence.
      await page.reload(); evidence.refreshes += 1;
      await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible();
      expect(await status()).toEqual(completed);
      expect(await replans()).toEqual(finalReplans);
      expect(await binding()).toEqual(finalBinding);
      expect(await nodesFor(correctedVersion.id)).toEqual(finalNodes);
      expect(await versionById(correctedVersion.id)).toEqual(correctedVersion);
      await expectHistory(); await expectBudgetAndManuscript();
      await captureSurface(page, execution, info, `replacement-completed-${viewport.width}.png`);
      expect(evidence.externalRequests).toBe(0); expect(evidence.pageErrors).toBe(0);
      Object.assign(evidence, { completedRuns: 1, rerunNodes: 4, completedSteps: 14, completedPersisted: true,
        oldOutputsPreserved: true, oldPlanPreserved: true, budgetPreserved: true, manuscriptUnchanged: true, noOverflow: true });
    });
  });
}
