import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { validateResearchPlan, type ResearchPlan } from "../../backend/src/lib/research-plan-contract.js";
import type { ReplanGenerationView } from "../src/components/research/ResearchReplanGenerationPanel.js";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  exportViewports, openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount, type ExportDatabase
} from "./helpers/export-loop.js";

// Discovery is read-only. Do not import backend env/client or launch shared services here.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.E2E_RESEARCH_REPLAN_GENERATION !== "1" || process.env.E2E_MYSQL_3307_HANDED_OVER !== "1"
  || process.env.E2E_API_ORIGIN !== EXPORT_API_ORIGIN,
  "Wait for the coordinator's MySQL 3307 handover and use the dedicated generation runner.");
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off", actionTimeout: 10_000, navigationTimeout: 20_000 });

const HASH = /^[a-f0-9]{64}$/;
const terminal = ["completed", "failed", "cancelled", "partial"];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const fixtureText = (kind: string, occurrence: number) => `Local rework fixture ${kind} ${occurrence}. Complete synthetic draft. Evidence gaps remain explicit; no external research was performed.`;
const generatedProposal = { schemaVersion: 1, actions: ["Separate evidence from uncertainty."],
  checkpoints: ["State evidence gaps explicitly."], evidenceKeys: [] };
type DbNode = ExportDatabase["schema"]["researchPlanNodeRuns"]["$inferSelect"];
type Usage = { inputTokens: number; outputTokens: number; reasoningTokens: number; costMicros: number };
type RunView = {
  id: string; version: number; status: string; currentStep: number; answer: string | null;
  researchContext: { projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: number | null;
    planVersionId: number; planVersionPublicId: string; planContentHash: string };
  researchBudget: Usage & { mode: string; unknownCalls: number; maxTokens: number; maxCostMicros: number };
  planNodes: Array<{ id: string; version: number; key: string; title: string; status: string; attempt: number;
    reused: boolean; outputHash: string | null; usedInputTokens: number; usedOutputTokens: number; usedCostMicros: number }>;
  replanGeneration: { available: boolean; active: boolean; candidates: Array<{ id: string; key: string; version: number; outputHash: string }> };
};
type PlanView = { plan: { id: string; currentVersion: {
  id: string; contentHash: string; versionNo: number; status: string; plannerSource: string
} } };
type Preview = {
  id: string; version: number; status: string; scope: string; operation: string; targetNodeKey: string | null;
  constraint: string; constraintHash: string; previewHash: string;
  basePlanVersion: { id: string; hash: string }; candidatePlanVersion: { id: string; hash: string };
  nodes: Array<{ nodeKey: string; action: string; direct: boolean }>;
};
type CallView = { id: number; nodeKey: string; purpose: string; generationId: string | null;
  accounting: string; canReconcile: boolean; usage: Usage | null };
type CallArgs = { schemaVersion: 1; nodeKey: string; nodeRunId: number; reservedWallTimeMs: number } | {
  schemaVersion: 2; purpose: "replan_generation"; generationId: number; inputHash: string; reservedWallTimeMs: number
};
type CallResult = { schemaVersion: 1; accounting: string; usage: Usage };
type ModelCounts = { calls: number; generation: number; analyze: number; draft: number; review: number; outline: number;
  invalid: number; fullDraftInputs: number; feedbackInputs: number; upstreamInputs: number; revisedDraftInputs: number };
function newSummary(width: number) {
  return { width, completedSteps: 0, refreshes: 0, completedRuns: 0, generationRequests: 0, replanDecisions: 0,
    rejectedCandidates: 0, approvedCandidates: 0, pauseCommands: 0, resumeCommands: 0, reviewApprovals: 0,
    proposalCreations: 0, proposalAcceptances: 0, modelCalls: 0, generationCalls: 0, nodeCalls: 0,
    inputTokens: 0, outputTokens: 0, costMicros: 0, externalRequests: 0, pageErrors: 0, screenshots: 0,
    fixtureCleaned: false, connectionsClosed: false, metricsCaptured: false, stylePipelineVerified: false, previewPersisted: false, rejectionPreservedBinding: false,
    approvalStayedPaused: false, explicitResume: false, upstreamReused: false, oldOutputsPreserved: false,
    oldPlanPreserved: false, generationChargedToRun: false, draftBucketUnaffected: false, historyVerified: false,
    manuscriptUnchangedUntilAcceptance: false, acceptedRevisionPersisted: false, noOverflow: false };
}

async function modelCounts(width: number): Promise<ModelCounts> {
  expect([1280, 390]).toContain(width);
  const response = await fetch(`http://127.0.0.1:8791/__generation/${width}`, {
    redirect: "error", signal: AbortSignal.timeout(3000)
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function mutate<T>(page: Page, procedure: "researchManuscripts.commitRevision" | "agentRuns.cancel", input: Record<string, unknown>): Promise<T> {
  // Seed a nonempty confirmed baseline and cancel in teardown; feature actions use real UI.
  const response = await page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const result = await fetch(`${origin}/trpc/${procedure}`, { method: "POST", credentials: "include", redirect: "error",
      signal: AbortSignal.timeout(15_000), body: JSON.stringify(input),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) } });
    const body = await result.json();
    return { status: result.status, data: body.result?.data,
      error: body.error ? { code: body.error.data?.code, message: body.error.message } : undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
  return exportSuccess<T>(response);
}

async function manuscriptFingerprint(database: ExportDatabase, id: number) {
  const { db, schema: s } = database;
  const [head] = await db.select({ version: s.researchManuscripts.version, revisionId: s.researchManuscripts.currentRevisionId })
    .from(s.researchManuscripts).where(eq(s.researchManuscripts.id, id));
  const revisions = await db.select().from(s.manuscriptRevisions)
    .where(eq(s.manuscriptRevisions.manuscriptId, id)).orderBy(asc(s.manuscriptRevisions.id));
  const sections = await db.select().from(s.manuscriptSections)
    .where(eq(s.manuscriptSections.manuscriptId, id)).orderBy(asc(s.manuscriptSections.id));
  return { head, revisions, sections: sections.map(({ content, ...row }) => ({ ...row, actualHash: digest(content) })) };
}

function nodeBucket(node: DbNode) {
  return { attempt: node.attempt, usedInputTokens: node.usedInputTokens, usedOutputTokens: node.usedOutputTokens,
    usedReasoningTokens: node.usedReasoningTokens, usedCostMicros: node.usedCostMicros,
    activeWallTimeMs: node.activeWallTimeMs, usedToolCalls: node.usedToolCalls, maxTokens: node.maxTokens,
    maxCostMicros: node.maxCostMicros, maxAttempts: node.maxAttempts };
}
function immutableNode(node: DbNode) {
  return { id: node.id, publicId: node.publicId, planVersionId: node.planVersionId, nodeKey: node.nodeKey,
    nodeSpecHash: node.nodeSpecHash, executionBasisHash: node.executionBasisHash, executionInputHash: node.executionInputHash,
    checkpointVersion: node.checkpointVersion, checkpoint: node.checkpoint, outputKind: node.outputKind,
    outputHash: node.outputHash, outputContentHash: node.outputContent === null ? null : digest(node.outputContent),
    outputArtifactType: node.outputArtifactType, outputArtifactId: node.outputArtifactId,
    startedAt: node.startedAt, completedAt: node.completedAt, bucket: nodeBucket(node) };
}

async function expectFits(page: Page, surface: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect(surface).toBeVisible();
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth)).toBeLessThanOrEqual(1);
  expect(await surface.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
  })).toBe(true);
  expect(await surface.locator('input,textarea,select,button,[aria-label="完整重做要求"],[aria-label="生成原始反馈"]')
    .evaluateAll(elements => elements.every(element => {
      const rect = element.getBoundingClientRect();
      return rect.width === 0 || (rect.left >= -1 && rect.right <= innerWidth + 1);
    }))).toBe(true);
}

async function captureSurface(page: Page, surface: Locator, info: TestInfo, name: string) {
  await expectFits(page, surface);
  // CSS redaction is active before Playwright scrolls/captures. No traces, raw DOM,
  // HAR, videos, provider text or authenticated request bodies become evidence.
  const privateSelectors = 'code,input,textarea,select,.prose,.research-replan-generation__text,'
    + '.research-replan-generation__meta,.research-replan-generation__result ol,.research-replan-generation__result ul,'
    + '.research-model-calls__meta,.research-model-calls__row > b,[aria-label="约束原文"],pre,'
    + '.research-node-approval-input p,.research-node-approval-input b,[aria-label="节点人工确认"] > p:not(:first-child):not(:last-child),'
    + '[aria-labelledby="proposal-review-title"] p,[aria-labelledby="proposal-review-title"] dd,'
    + '[aria-labelledby="proposal-review-title"] h4,[aria-labelledby="proposal-review-title"] del,[aria-labelledby="proposal-review-title"] ins';
  const redaction = await page.addStyleTag({ content: `
    .topbar, .site-header { visibility: hidden !important; }
    ${privateSelectors}, ${privateSelectors.split(',').map(selector => `${selector} *`).join(',')} {
      color: transparent !important; -webkit-text-fill-color: transparent !important;
      text-shadow: none !important; caret-color: transparent !important; }
  ` });
  try {
    await surface.screenshot({ path: info.outputPath(name), animations: "disabled" });
  } finally {
    await redaction.evaluate(element => element.parentNode?.removeChild(element));
  }
}

async function cleanup(database: ExportDatabase, accounts: ExportAccount[]) {
  if (!accounts.length) return;
  const { db, schema: s } = database;
  const accountIds = accounts.map(account => account.id);
  const projects = await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.ownerId, accountIds));
  const projectIds = projects.map(project => project.id);
  const runs = await db.select({ id: s.agentRuns.id, publicId: s.agentRuns.publicId, status: s.agentRuns.status, leaseOwner: s.agentRuns.leaseOwner })
    .from(s.agentRuns).where(inArray(s.agentRuns.userId, accountIds));
  expect(runs.every(run => terminal.includes(run.status) && run.leaseOwner === null)).toBe(true);
  const runIds = runs.map(run => run.id);
  const runPublicIds = runs.map(run => run.publicId);
  if (runIds.length) {
    const jobs = await db.select({ status: s.researchReplanGenerationJobs.status, leaseOwner: s.researchReplanGenerationJobs.leaseOwner })
      .from(s.researchReplanGenerationJobs).where(inArray(s.researchReplanGenerationJobs.runId, runIds));
    expect(jobs.every(job => !["queued", "running"].includes(job.status) && job.leaseOwner === null)).toBe(true);
    const calls = await db.select({ startedAt: s.agentRunSteps.startedAt, args: s.agentRunSteps.args })
      .from(s.agentRunSteps).where(and(inArray(s.agentRunSteps.runId, runIds), eq(s.agentRunSteps.kind, "research_model")));
    const lastWindow = Math.max(0, ...calls.map(call => call.startedAt.getTime() + (call.args as CallArgs).reservedWallTimeMs + 1000));
    await expect.poll(() => Date.now() >= lastWindow, { timeout: 8000, intervals: [100, 200, 300] }).toBe(true);
  }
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
      await tx.delete(s.auditLogs).where(and(eq(s.auditLogs.targetType, "agent_run"), inArray(s.auditLogs.targetId, runPublicIds)));
      // Jobs reference both preview and source node, so remove owned jobs first.
      await tx.delete(s.researchReplanGenerationJobs).where(inArray(s.researchReplanGenerationJobs.runId, runIds));
      await tx.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
      await tx.delete(s.agentRunReplanNodes).where(inArray(s.agentRunReplanNodes.runId, runIds));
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
  if (runPublicIds.length) expect(await db.select({ id: s.auditLogs.id }).from(s.auditLogs)
    .where(and(eq(s.auditLogs.targetType, "agent_run"), inArray(s.auditLogs.targetId, runPublicIds)))).toEqual([]);
  expect(await db.select({ id: s.agentRuns.id }).from(s.agentRuns).where(inArray(s.agentRuns.userId, accountIds))).toEqual([]);
  if (projectIds.length) {
    for (const table of [s.researchReplanGenerationJobs, s.agentRunReplans, s.agentRunReplanNodes, s.researchPlanNodeRuns,
      s.researchPlanVersions, s.researchPlans, s.researchManuscripts, s.manuscriptRevisions, s.manuscriptSections,
      s.manuscriptProposals, s.manuscriptProposalSections, s.projectMembers]) {
      expect(await db.select({ projectId: table.projectId }).from(table).where(inArray(table.projectId, projectIds))).toEqual([]);
    }
    expect(await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.id, projectIds))).toEqual([]);
  }
}

for (const viewport of exportViewports) {
  test.describe(`real draft rework generation ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });
    let database: ExportDatabase | undefined, accounts: ExportAccount[] = [];
    let summary: ReturnType<typeof newSummary> | undefined;

    test.afterEach(async ({ page }, info) => {
      test.setTimeout(45_000);
      if (!database) return;
      try {
        // Preserve actual sends and charged usage even when a feature assertion failed.
        // A diagnostic read failure must never prevent owned-fixture cleanup.
        if (summary) {
          try {
            const counts = await modelCounts(viewport.width);
            summary.modelCalls = counts.calls; summary.generationCalls = counts.generation;
            summary.nodeCalls = counts.analyze + counts.draft + counts.review + counts.outline;
            const { db, schema: s } = database;
            const rows = accounts.length ? await db.select({ args: s.agentRunSteps.args, result: s.agentRunSteps.result })
              .from(s.agentRunSteps).innerJoin(s.agentRuns, eq(s.agentRuns.id, s.agentRunSteps.runId))
              .where(and(inArray(s.agentRuns.userId, accounts.map(account => account.id)), eq(s.agentRunSteps.kind, "research_model"))) : [];
            const total = rows.reduce((sum, row) => {
              const result = row.result as { accounting: string; usage?: Usage };
              const usage = result.accounting === "unknown" ? (row.args as { reserved: Usage }).reserved : result.usage;
              if (!usage) throw Error("Missing fixture accounting");
              return { inputTokens: sum.inputTokens + usage.inputTokens, outputTokens: sum.outputTokens + usage.outputTokens,
                costMicros: sum.costMicros + usage.costMicros };
            }, { inputTokens: 0, outputTokens: 0, costMicros: 0 });
            Object.assign(summary, total); summary.metricsCaptured = true;
          } catch { summary.metricsCaptured = false; }
        }
        if (accounts.length) {
          const { db, schema: s } = database;
          const owned = inArray(s.agentRuns.userId, accounts.map(account => account.id));
          const runs = await db.select({ id: s.agentRuns.publicId, status: s.agentRuns.status }).from(s.agentRuns).where(owned);
          for (const run of runs) if (!terminal.includes(run.status)) await mutate(page, "agentRuns.cancel", { id: run.id });
          await expect.poll(async () => (await db.select({ status: s.agentRuns.status, leaseOwner: s.agentRuns.leaseOwner })
            .from(s.agentRuns).where(owned)).every(run => terminal.includes(run.status) && run.leaseOwner === null), { timeout: 15_000 }).toBe(true);
        }
        await cleanup(database, accounts);
        if (summary) summary.fixtureCleaned = true;
      } finally {
        try { await database.pool.end(); if (summary) summary.connectionsClosed = true; }
        finally {
          if (summary) info.annotations.push({ type: "replan-generation-summary", description: JSON.stringify(summary) });
          database = undefined; accounts = []; summary = undefined;
        }
      }
    });

    test("generate, reject, approve, explicitly resume and manually accept a durable reworked draft", async ({ page }, info) => {
      test.setTimeout(190_000);
      const evidence = newSummary(viewport.width); summary = evidence;
      const phase = (id: number) => { evidence.completedSteps = id - 1; info.annotations.push({ type: "generation-phase", description: String(id) }); };
      const activate = async (locator: Locator) => {
        await expect(locator).toBeEnabled();
        if (viewport.width === 390) await locator.tap(); else await locator.click();
      };
      const screenshot = async (surface: Locator, state: string) => {
        await captureSurface(page, surface, info, `generation-${state}-${viewport.width}.png`); evidence.screenshots += 1;
      };
      phase(1);
      expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
      expect(process.env.RESEARCH_EXECUTOR_MODE).toBe("model");
      expect(process.env.RESEARCH_EXECUTOR_MODEL_ID).toBe("customer-openai");
      expect(process.env.RESEARCH_EXECUTOR_TIMEOUT_MS).toBe("3000");
      expect(process.env.CUSTOM_LLM_BASE_URL).toBe("http://127.0.0.1:8791/v1");
      expect((await modelCounts(viewport.width)).calls).toBe(0);
      database = await openExportDatabase();
      const { db, schema: s } = database;
      page.on("pageerror", () => { evidence.pageErrors += 1; });
      await page.context().route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
        evidence.externalRequests += 1; await route.abort("blockedbyclient");
      });
      await page.context().routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
        evidence.externalRequests += 1; socket.close();
      });
      const mutationCounters: Record<string, keyof typeof evidence> = {
        "agentRuns.generateReplan": "generationRequests", "agentRuns.decideReplan": "replanDecisions",
        "agentRuns.pause": "pauseCommands", "agentRuns.resume": "resumeCommands", "agentRuns.decideNode": "reviewApprovals",
        "researchProposals.createFromAgentRun": "proposalCreations", "researchProposals.accept": "proposalAcceptances"
      };
      page.on("request", request => {
        if (request.method() !== "POST" || new URL(request.url()).origin !== EXPORT_API_ORIGIN) return;
        for (const name of procedureNames(request)) {
          const key = mutationCounters[name];
          if (key) (evidence[key] as number) += 1;
        }
      });
      const marker = `e2e-rework-${randomUUID()}`;
      accounts = await createExportAccounts(database, marker);
      await loginExportAccount(page, accounts.find(account => account.role === "user")!);

      phase(2);
      await page.goto("/research");
      await page.getByLabel("项目名称", { exact: true }).fill(marker);
      const creatingProject = page.waitForResponse(response => procedureNames(response).includes("researchProjects.create"));
      await activate(page.getByRole("button", { name: "创建项目", exact: true }));
      const project = await readExportResponse<{ id: number }>(await creatingProject, "researchProjects.create");
      await expect(page).toHaveURL(`/research/${project.id}`);
      await page.getByLabel("文稿名称", { exact: true }).fill("Synthetic rework manuscript");
      const creatingManuscript = page.waitForResponse(response => procedureNames(response).includes("researchManuscripts.create"));
      await activate(page.getByRole("button", { name: "创建第一份文稿", exact: true }));
      const manuscript = await readExportResponse<{ id: number }>(await creatingManuscript, "researchManuscripts.create");
      type ManuscriptView = { version: number; currentRevision: { id: number; revisionNo: number };
        sections: Array<{ sectionKey: string; heading: string; level: number; sortOrder: number; content: string }> };
      const readManuscript = async () => exportSuccess(await browserExportQuery<ManuscriptView>(page, "researchManuscripts.byId", {
        projectId: project.id, manuscriptId: manuscript.id
      }));
      const blank = await readManuscript();
      await mutate(page, "researchManuscripts.commitRevision", {
        projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: blank.version,
        baseRevisionId: blank.currentRevision.id, idempotencyKey: randomUUID(), changeSummary: "Synthetic rework baseline",
        sections: blank.sections.map(section => ({ sectionKey: section.sectionKey, heading: section.heading,
          level: section.level, sortOrder: section.sortOrder,
          content: "Confirmed synthetic manuscript. Keep its original revision intact until manual acceptance." }))
      });
      const original = await readManuscript();
      expect(original.currentRevision.revisionNo).toBe(2);
      const fingerprint = await manuscriptFingerprint(database, manuscript.id);

      phase(3);
      await page.goto("/agent");
      await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption(String(project.id));
      await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption(String(manuscript.id));
      await expect(page.getByText(`将固定输入 revision #${original.currentRevision.id}`, { exact: true })).toBeVisible();
      await page.getByLabel("任务目标", { exact: true }).fill(`rework-${viewport.width}: Produce a complete draft and state the limits of available evidence.`);
      const creatingPlan = page.waitForResponse(response => procedureNames(response).includes("researchPlans.create"));
      await activate(page.getByRole("button", { name: "生成可审阅计划", exact: true }));
      const created = await readExportResponse<PlanView>(await creatingPlan, "researchPlans.create");
      expect(created.plan.currentVersion).toMatchObject({ status: "draft", plannerSource: "deterministic", versionNo: 1 });
      const approval = page.getByLabel("研究计划审批", { exact: true });
      const approvingPlan = page.waitForResponse(response => procedureNames(response).includes("researchPlans.decide"));
      await activate(approval.getByRole("button", { name: "批准并锁定 v1", exact: true }));
      await readExportResponse(await approvingPlan, "researchPlans.decide");
      const [baseVersion] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, created.plan.currentVersion.id));
      const basePlan: ResearchPlan = validateResearchPlan(baseVersion!.planJson).plan;
      expect(basePlan.nodes.map(node => node.key)).toEqual(["retrieve", "analyze", "draft", "review"]);
      expect(basePlan.budget.maxTokens).toBe(163_000);
      const start = approval.getByRole("button", { name: "按 v1 启动（未绑定上下文包）", exact: true });
      await expect(start).toBeDisabled();
      await approval.getByRole("checkbox", { name: /^同意将本任务的冻结文稿、资料和节点结果发送至模型/ }).check();
      const starting = page.waitForResponse(response => procedureNames(response).includes("researchPlans.startRun"));
      await activate(start);
      const runId = (await readExportResponse<{ run: RunView }>(await starting, "researchPlans.startRun")).run.id;
      const [runRow] = await db.select({ id: s.agentRuns.id }).from(s.agentRuns).where(eq(s.agentRuns.publicId, runId));
      const internalRunId = runRow!.id;
      const status = async () => exportSuccess(await browserExportQuery<{ run: RunView }>(page, "agentRuns.status", { id: runId })).run;
      const jobs = async () => exportSuccess(await browserExportQuery<{ items: ReplanGenerationView[] }>(page, "agentRuns.replanGenerations", { id: runId, limit: 20 })).items;
      const replans = async () => exportSuccess(await browserExportQuery<{ items: Preview[] }>(page, "agentRuns.replans", { id: runId })).items;
      const callViews = async () => exportSuccess(await browserExportQuery<{ items: CallView[] }>(page, "agentRuns.modelCalls", { id: runId, limit: 20 })).items;
      const nodesFor = (version: number) => db.select().from(s.researchPlanNodeRuns)
        .where(and(eq(s.researchPlanNodeRuns.runId, internalRunId), eq(s.researchPlanNodeRuns.planVersionId, version))).orderBy(asc(s.researchPlanNodeRuns.ordinal));
      const binding = async () => (await db.select().from(s.agentRunResearchBindings).where(eq(s.agentRunResearchBindings.runId, internalRunId)))[0]!;
      const persistedJobs = () => db.select().from(s.researchReplanGenerationJobs)
        .where(eq(s.researchReplanGenerationJobs.runId, internalRunId)).orderBy(asc(s.researchReplanGenerationJobs.id));
      const persistedCalls = () => db.select().from(s.agentRunSteps)
        .where(and(eq(s.agentRunSteps.runId, internalRunId), eq(s.agentRunSteps.kind, "research_model"))).orderBy(asc(s.agentRunSteps.id));
      const current = page.getByLabel("当前任务", { exact: true });
      const panel = current.getByRole("region", { name: "草稿重做建议", exact: true });
      const replanPanel = current.getByRole("region", { name: "运行中计划约束", exact: true });
      const callsPanel = current.getByLabel("模型调用与人工对账", { exact: true });
      const gate = current.getByLabel("节点人工确认", { exact: true });
      const previewFor = (id: string) => replanPanel.getByRole("listitem", { name: `影响预览 ${id}`, exact: true });
      const rowFor = (id: string) => panel.getByRole("listitem", { name: `生成记录 ${id}`, exact: true });

      phase(4);
      await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 30_000 });
      const initialRun = await status();
      expect(initialRun.planNodes.map(node => [node.key, node.status, node.attempt])).toEqual([
        ["retrieve", "succeeded", 1], ["analyze", "succeeded", 1], ["draft", "succeeded", 1], ["review", "waiting_for_user", 0]
      ]);
      const baseNodes = await nodesFor(baseVersion!.id);
      const draft = baseNodes.find(node => node.nodeKey === "draft")!;
      expect(draft.outputContent).toBe(fixtureText("draft", 1));
      await expect(gate).toContainText(fixtureText("draft", 1));
      // Snapshot services must load the real utility CSS pipeline as well as plain CSS.
      await expect(gate).toHaveCSS("padding", "12px");
      await expect(gate).toHaveCSS("border-radius", "12px");
      evidence.stylePipelineVerified = true;
      const initialCalls = await persistedCalls();
      expect(initialCalls).toHaveLength(2);
      const pausing = page.waitForResponse(response => procedureNames(response).includes("agentRuns.pause"));
      await activate(current.getByRole("button", { name: "暂停任务", exact: true }));
      await activate(page.getByRole("alertdialog", { name: "暂停科研 Agent 任务", exact: true }).getByRole("button", { name: "确认暂停", exact: true }));
      await readExportResponse(await pausing, "agentRuns.pause");
      await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      const baseBinding = await binding();
      expect(await nodesFor(baseVersion!.id)).toEqual(baseNodes);

      const assertAccounting = async (generationCount: number, nodeCount: number) => {
        const all = await persistedCalls(), view = await status();
        const generated = all.filter(call => (call.args as CallArgs).schemaVersion === 2);
        const ordinary = all.filter(call => (call.args as CallArgs).schemaVersion === 1);
        expect(generated).toHaveLength(generationCount); expect(ordinary).toHaveLength(nodeCount);
        for (const call of all) {
          const args = call.args as CallArgs;
          expect(call).toMatchObject({ status: "completed", result: { schemaVersion: 1, accounting: "verified", usage:
            args.schemaVersion === 2 ? { inputTokens: 43, outputTokens: 23, reasoningTokens: 0, costMicros: 89 }
              : { inputTokens: 31, outputTokens: 7, reasoningTokens: 0, costMicros: 45 } } });
          if (args.schemaVersion === 2) {
            expect(args.purpose).toBe("replan_generation");
            expect(args).not.toHaveProperty("nodeKey"); expect(args).not.toHaveProperty("nodeRunId");
          }
        }
        const total = all.reduce((sum, call) => {
          const usage = (call.result as CallResult).usage;
          return { inputTokens: sum.inputTokens + usage.inputTokens, outputTokens: sum.outputTokens + usage.outputTokens,
            costMicros: sum.costMicros + usage.costMicros };
        }, { inputTokens: 0, outputTokens: 0, costMicros: 0 });
        expect(view.researchBudget).toMatchObject({ ...total, unknownCalls: 0, mode: "model" });
        const budget = current.getByLabel("研究任务模型用量", { exact: true });
        await expect(budget).toContainText(`已用及预留：${(total.inputTokens + total.outputTokens).toLocaleString("zh-CN")} / 163,000 token`);
        await expect(budget).not.toContainText("待确认用量");
        await expectFits(page, budget);
        const currentNodes = await nodesFor(view.researchContext.planVersionId);
        for (const node of currentNodes) {
          const ownCalls = ordinary.filter(call => (call.args as { nodeKey: string }).nodeKey === node.nodeKey);
          expect(node.usedInputTokens).toBe(ownCalls.length * 31);
          expect(node.usedOutputTokens).toBe(ownCalls.length * 7);
          expect(node.usedCostMicros).toBe(ownCalls.length * 45);
        }
        expect(new Set(generated.map(call => (call.args as { generationId: number }).generationId)).size).toBe(generationCount);
        return total;
      };

      const generate = async (ordinal: number) => {
        await expect.poll(async () => (await status()).replanGeneration.available, { timeout: 10_000 }).toBe(true);
        const target = panel.getByRole("combobox", { name: "重做目标草稿", exact: true });
        await expect(target).toBeEnabled();
        const before = await status();
        await target.selectOption({ label: `${before.planNodes.find(node => node.key === "draft")!.title} · draft` });
        const feedback = `rework feedback ${ordinal}: State evidence gaps and separate findings from uncertainty.`;
        await panel.getByRole("textbox", { name: /^重做反馈/ }).fill(feedback);
        await expectFits(page, panel);
        const pending = page.waitForResponse(response => procedureNames(response).includes("agentRuns.generateReplan"));
        await activate(panel.getByRole("button", { name: "生成重做建议", exact: true }));
        const response = await pending;
        expect(procedureInput(response.request(), "agentRuns.generateReplan")).toMatchObject({
          id: runId, nodeId: draft.publicId, expectedRunVersion: before.version, expectedNodeVersion: draft.version,
          expectedPlanVersionId: baseVersion!.publicId, expectedPlanContentHash: baseVersion!.contentHash,
          expectedDraftOutputHash: draft.outputHash, feedback
        });
        const jobId = (await readExportResponse<{ job: ReplanGenerationView }>(response, "agentRuns.generateReplan")).job.id;
        await expect(rowFor(jobId)).toContainText("建议已生成", { timeout: 30_000 });
        await expect(rowFor(jobId)).toContainText("用量已记账");
        const job = (await jobs()).find(item => item.id === jobId)!;
        expect(job).toMatchObject({ status: "ready", accounting: "verified", canCancel: false,
          feedback, targetNode: { id: draft.publicId, key: "draft" }, result: { proposal: generatedProposal } });
        expect(job.result!.constraint).toContain(feedback);
        await expect(rowFor(jobId).getByLabel("完整重做要求", { exact: true })).toHaveText(job.result!.constraint);
        await expect(rowFor(jobId).getByLabel("改进行动", { exact: true })).toContainText(generatedProposal.actions[0]!);
        await expect(rowFor(jobId).getByLabel("重做检查点", { exact: true })).toContainText(generatedProposal.checkpoints[0]!);
        const preview = (await replans()).find(item => item.id === job.replanId)!;
        expect(preview).toMatchObject({ scope: "node", operation: "append", status: "proposed", targetNodeKey: "draft",
          constraint: job.result!.constraint, basePlanVersion: { id: baseVersion!.publicId, hash: baseVersion!.contentHash } });
        expect(preview.nodes.map(node => [node.nodeKey, node.action])).toEqual([
          ["retrieve", "reuse"], ["analyze", "reuse"], ["draft", "rerun"], ["review", "rerun"]
        ]);
        await activate(rowFor(jobId).getByRole("link", { name: "查看影响预览与审批", exact: true }));
        await expect(previewFor(preview.id)).toBeVisible();
        await expect(previewFor(preview.id)).toContainText(preview.constraint);
        await expect(current.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
        expect((await status()).status).toBe("paused");
        expect(await binding()).toEqual(baseBinding);
        expect(await nodesFor(baseVersion!.id)).toEqual(baseNodes);
        expect(await manuscriptFingerprint(database!, manuscript.id)).toEqual(fingerprint);
        const saved = (await persistedJobs()).find(item => item.publicId === jobId)!;
        expect(saved).toMatchObject({ status: "ready", dispatchState: "received", attempt: 1, leaseEpoch: 1,
          leaseOwner: null, leaseExpiresAt: null, targetNodeRunId: draft.id, basePlanVersionId: baseVersion!.id });
        expect(saved.inputHash).toMatch(HASH); expect(saved.compiledResultHash).toMatch(HASH);
        expect(saved.frozenInput).toMatchObject({ draft: { outputContent: fixtureText("draft", 1), outputHash: draft.outputHash },
          feedback: { original: feedback, normalized: feedback } });
        const call = (await persistedCalls()).find(item => item.id === saved.callStepId)!;
        expect(call.args).toMatchObject({ schemaVersion: 2, purpose: "replan_generation", generationId: saved.id, inputHash: saved.inputHash });
        const [savedPreview] = await db.select({ id: s.agentRunReplans.id }).from(s.agentRunReplans).where(eq(s.agentRunReplans.publicId, preview.id));
        expect(saved.outputReplanId).toBe(savedPreview!.id);
        await assertAccounting(ordinal, 2);
        return { job, preview, saved };
      };

      const decide = async (preview: Preview, decision: "approve" | "reject") => {
        const surface = previewFor(preview.id);
        if (decision === "reject") await surface.getByLabel("决定理由（拒绝时必填，最多 500 字）", { exact: true })
          .fill("Synthetic rejection: preserve the current approved plan.");
        await activate(surface.getByRole("button", { name: decision === "approve" ? "批准影响范围" : "拒绝本次修订", exact: true }));
        const dialog = page.getByRole("alertdialog", { name: decision === "approve" ? "批准计划影响范围" : "拒绝计划修订", exact: true });
        const pending = page.waitForResponse(response => procedureNames(response).includes("agentRuns.decideReplan"));
        await activate(dialog.getByRole("button", { name: decision === "approve" ? "确认批准并切换" : "确认拒绝", exact: true }));
        const reply = await readExportResponse<{ replan: Preview }>(await pending, "agentRuns.decideReplan");
        expect(reply.replan.status).toBe(decision === "approve" ? "approved" : "rejected");
        await expect(surface).toContainText(decision === "approve" ? "已批准并切换" : "已拒绝");
        await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      };

      phase(5);
      const first = await generate(1);
      await screenshot(panel, "preview");
      phase(6);
      await page.reload(); evidence.refreshes += 1;
      await expect(rowFor(first.job.id)).toContainText("建议已生成");
      await expect(previewFor(first.preview.id)).toContainText(first.preview.constraint);
      expect((await persistedJobs())[0]).toEqual(first.saved);
      expect((await modelCounts(viewport.width)).generation).toBe(1);
      evidence.previewPersisted = true;
      phase(7);
      await decide(first.preview, "reject"); evidence.rejectedCandidates += 1;
      expect(await binding()).toEqual(baseBinding);
      expect(await nodesFor(baseVersion!.id)).toEqual(baseNodes);
      expect((await status()).status).toBe("paused");
      await expect(current.getByRole("button", { name: "恢复任务", exact: true })).toBeEnabled();
      evidence.rejectionPreservedBinding = true;
      phase(8);
      // Submit again immediately through current UI state; no reload to repair stale eligibility.
      const second = await generate(2);
      expect(second.preview.id).not.toBe(first.preview.id);
      expect(second.job.id).not.toBe(first.job.id);
      const generatedJobs = await persistedJobs(); expect(generatedJobs).toHaveLength(2);
      expect((await modelCounts(viewport.width)).generation).toBe(2);
      evidence.generationChargedToRun = true; evidence.draftBucketUnaffected = true;
      phase(9);
      await decide(second.preview, "approve"); evidence.approvedCandidates += 1;
      const switched = await binding(), approved = await status();
      expect(switched.planVersionId).not.toBe(baseBinding.planVersionId);
      expect(approved).toMatchObject({ status: "paused", currentStep: 2 });
      const approvedNodes = await nodesFor(switched.planVersionId!);
      expect(approvedNodes.map(node => [node.nodeKey, node.status, node.attempt])).toEqual([
        ["retrieve", "succeeded", 1], ["analyze", "succeeded", 1], ["draft", "ready", 1], ["review", "pending", 0]
      ]);
      for (const node of approvedNodes.slice(0, 2)) {
        const old = baseNodes.find(value => value.nodeKey === node.nodeKey)!;
        expect(node.reusedFromNodeRunId).toBe(old.id);
        expect(node.outputHash).toBe(old.outputHash); expect(node.outputContent).toBe(old.outputContent);
        expect(nodeBucket(node)).toEqual(nodeBucket(old));
      }
      expect(nodeBucket(approvedNodes.find(node => node.nodeKey === "draft")!)).toEqual(nodeBucket(draft));
      expect((await nodesFor(baseVersion!.id)).map(immutableNode)).toEqual(baseNodes.map(immutableNode));
      const [oldPlan] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, baseVersion!.id));
      expect(oldPlan!.planJson).toEqual(baseVersion!.planJson); expect(oldPlan!.contentHash).toBe(baseVersion!.contentHash);
      const [newPlan] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, switched.planVersionId!));
      const candidate = validateResearchPlan(newPlan!.planJson).plan;
      expect(candidate).toEqual({ ...basePlan, nodes: basePlan.nodes.map(node => node.key === "draft"
        ? { ...node, instructions: candidate.nodes.find(value => value.key === "draft")!.instructions } : node) });
      expect(candidate.nodes.find(node => node.key === "draft")!.instructions).toContain(second.job.result!.constraint);
      expect((await modelCounts(viewport.width)).calls).toBe(4);
      evidence.approvalStayedPaused = true; evidence.upstreamReused = true; evidence.oldPlanPreserved = true;
      await screenshot(panel, "paused");
      phase(10);
      await page.reload(); evidence.refreshes += 1;
      await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      await expect(rowFor(first.job.id)).toContainText("建议已生成");
      await expect(rowFor(second.job.id)).toContainText("建议已生成");
      await expect(previewFor(first.preview.id)).toContainText("已拒绝");
      await expect(previewFor(second.preview.id)).toContainText("已批准并切换");
      expect(await persistedJobs()).toEqual(generatedJobs);
      expect((await modelCounts(viewport.width)).calls).toBe(4);
      await assertAccounting(2, 2);
      const callList = await callViews();
      expect(callList.filter(call => call.purpose === "replan_generation").map(call => call.generationId).sort())
        .toEqual([first.job.id, second.job.id].sort());
      expect(callList.every(call => call.accounting === "verified" && call.canReconcile === false)).toBe(true);
      await expect(callsPanel.getByRole("button", { name: "人工对账", exact: true })).toHaveCount(0);
      for (const call of callList.filter(value => value.purpose === "replan_generation")) {
        await expect(callsPanel.getByRole("listitem", { name: `模型调用 ${call.id}`, exact: true })).toContainText("重做方案生成");
      }
      evidence.historyVerified = true;
      phase(11);
      const resuming = page.waitForResponse(response => procedureNames(response).includes("agentRuns.resume"));
      await activate(current.getByRole("button", { name: "恢复任务", exact: true }));
      await activate(page.getByRole("alertdialog", { name: "恢复科研 Agent 任务", exact: true }).getByRole("button", { name: "确认恢复", exact: true }));
      await readExportResponse(await resuming, "agentRuns.resume");
      evidence.explicitResume = true;
      await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 30_000 });
      const waiting = await status();
      expect(waiting.planNodes.map(node => [node.key, node.status, node.attempt, node.reused])).toEqual([
        ["retrieve", "succeeded", 1, true], ["analyze", "succeeded", 1, true],
        ["draft", "succeeded", 2, false], ["review", "waiting_for_user", 0, false]
      ]);
      await expect(gate).toContainText(fixtureText("draft", 2));
      await expect(gate).not.toContainText(fixtureText("draft", 1));
      await assertAccounting(2, 3);
      await screenshot(gate, "review");
      phase(12);
      const reviewing = page.waitForResponse(response => procedureNames(response).includes("agentRuns.decideNode"));
      await activate(gate.getByRole("button", { name: "批准并继续复核", exact: true }));
      await readExportResponse(await reviewing, "agentRuns.decideNode");
      await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 30_000 });
      const completed = await status();
      expect(completed.answer).toBe(fixtureText("review", 1));
      expect(completed.planNodes.map(node => [node.key, node.status, node.attempt])).toEqual([
        ["retrieve", "succeeded", 1], ["analyze", "succeeded", 1], ["draft", "succeeded", 2], ["review", "succeeded", 1]
      ]);
      const total = await assertAccounting(2, 4);
      Object.assign(evidence, total);
      evidence.completedRuns = 1;
      const counts = await modelCounts(viewport.width);
      expect(counts).toEqual({ calls: 6, generation: 2, analyze: 1, draft: 2, review: 1, outline: 0, invalid: 0,
        fullDraftInputs: 2, feedbackInputs: 2, upstreamInputs: 2, revisedDraftInputs: 1 });
      evidence.modelCalls = counts.calls; evidence.generationCalls = counts.generation;
      evidence.nodeCalls = counts.analyze + counts.draft + counts.review + counts.outline;
      expect((await nodesFor(baseVersion!.id)).map(immutableNode)).toEqual(baseNodes.map(immutableNode));
      expect((await persistedCalls()).slice(0, 2)).toEqual(initialCalls);
      evidence.oldOutputsPreserved = true;
      await page.reload(); evidence.refreshes += 1;
      await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible();
      await assertAccounting(2, 4);
      await expect(callsPanel.getByRole("listitem")).toHaveCount(6);
      await screenshot(callsPanel, "completed");

      phase(13);
      expect(await manuscriptFingerprint(database, manuscript.id)).toEqual(fingerprint);
      await current.getByRole("combobox", { name: "把结果建议写入章节", exact: true }).selectOption(original.sections[0]!.sectionKey);
      const proposing = page.waitForResponse(response => procedureNames(response).includes("researchProposals.createFromAgentRun"));
      await activate(current.getByRole("button", { name: "保存为待审文稿建议", exact: true }));
      const proposed = await readExportResponse<{ proposal: { id: number; status: string; baseRevisionId: number } }>(await proposing, "researchProposals.createFromAgentRun");
      expect(proposed.proposal).toMatchObject({ status: "pending", baseRevisionId: original.currentRevision.id });
      expect(await manuscriptFingerprint(database, manuscript.id)).toEqual(fingerprint);
      evidence.manuscriptUnchangedUntilAcceptance = true;
      await activate(current.getByRole("link", { name: "现在审阅", exact: true }));
      await expect(page).toHaveURL(`/research/${project.id}`);
      await expect(page.getByText(/^当前版本 v2/)).toBeVisible();
      await activate(page.getByRole("button", { name: new RegExp(`Agent 任务 ${runId.slice(0, 8)}`) }));
      const review = page.getByRole("dialog", { name: "审阅持久建议", exact: true });
      await expect(review).toContainText("固定基线");
      await expect(review).toHaveCSS("position", "fixed");
      await expect(review.locator(":scope > div")).toHaveCSS("padding", "24px");
      await screenshot(review.locator(":scope > div"), "proposal");
      phase(14);
      const accepting = page.waitForResponse(response => procedureNames(response).includes("researchProposals.accept"));
      await activate(review.getByRole("button", { name: "接受并创建新版本", exact: true }));
      const accepted = await readExportResponse<{ proposal: { status: string }; revision: { id: number; parentRevisionId: number; revisionNo: number } }>(await accepting, "researchProposals.accept");
      expect(accepted).toMatchObject({ proposal: { status: "accepted" }, revision: { parentRevisionId: original.currentRevision.id, revisionNo: 3 } });
      await expect(review).toHaveCount(0);
      const after = await manuscriptFingerprint(database, manuscript.id);
      expect(after.revisions).toHaveLength(fingerprint.revisions.length + 1);
      expect(after.revisions.filter(revision => revision.id !== accepted.revision.id)).toEqual(fingerprint.revisions);
      expect(after.sections.filter(section => section.revisionId !== accepted.revision.id)).toEqual(fingerprint.sections);
      expect(after.sections.find(section => section.revisionId === accepted.revision.id
        && section.sectionKey === original.sections[0]!.sectionKey)!.actualHash).toBe(digest(completed.answer!));
      phase(15);
      await page.reload(); evidence.refreshes += 1;
      await expect(page.getByText(/^当前版本 v3/)).toBeVisible();
      await expect.poll(async () => digest(await page.getByRole("textbox", { name: "正文", exact: true }).first().inputValue())).toBe(digest(completed.answer!));
      expect(await manuscriptFingerprint(database, manuscript.id)).toEqual(after);
      evidence.acceptedRevisionPersisted = true;
      expect(await modelCounts(viewport.width)).toEqual(counts);
      await expectFits(page, page.getByRole("textbox", { name: "正文", exact: true }).first());
      expect(evidence.externalRequests).toBe(0); expect(evidence.pageErrors).toBe(0);
      evidence.noOverflow = true; evidence.completedSteps = 15;
    });
  });
}
