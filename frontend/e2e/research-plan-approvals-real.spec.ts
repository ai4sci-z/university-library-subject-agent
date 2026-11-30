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

// The coordinator owns the existing API, frontend and MySQL fixture processes; no model is used.
// Do not import backend env/client modules, launch services, or record authenticated traffic.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.E2E_RESEARCH_PLAN_APPROVALS !== "1", "Run only with the dedicated plan approvals browser runner.");
test.describe.configure({ retries: 0 });
test.use({
  baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off", actionTimeout: 10_000, navigationTimeout: 20_000
});

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type PlanView = { plan: { id: string; projectId: number; version: number; currentVersion: {
  id: string; versionNo: number; contentHash: string; status: string; plannerSource: string; plan: ResearchPlan
} }; created?: boolean };
type ApprovalContext = {
  nodeTitle: string; nodeKind: string; instruction: string; approvalHash: string;
  upstreamTitle: string; upstreamOutputHash: string | null; preview: string;
  inputs: { nodeKey: string; title: string; outputHash: string; preview: string; truncated: boolean }[];
  frozenInput: { revisionId: number; sourceSnapshotCount: number };
};
type RunView = {
  id: string; version: number; status: string; currentStep: number; toolCallCount: number; answer: string | null;
  researchContext: { projectId: number; manuscriptId: number; inputRevisionId: number; outputProposalId: number | null };
  researchBudget: { mode: string; inputTokens: number; outputTokens: number; costMicros: number; unknownCalls: number };
  planNodes: Array<{ id: string; key: string; title: string; kind: string; status: string; attempt: number;
    usedInputTokens: number; usedOutputTokens: number; usedCostMicros: number; activeWallTimeMs: number;
    outputHash: string | null; version: number; approvalContext: ApprovalContext | null }>;
};
type SafeSummary = { width: number; completedRuns: number; rejectedRuns: number; approvalDecisions: number;
  rejectionDecisions: number; pauseCommands: number; resumeCommands: number; modelCalls: number;
  inputTokens: number; outputTokens: number; costMicros: number; fixtureCleaned: boolean };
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


async function captureCurrent(page: Page, testInfo: TestInfo, name: string) {
  const current = page.getByLabel("当前任务", { exact: true });
  const gate = current.getByLabel("节点人工确认", { exact: true });
  await expectNoOverflow(page, current);
  const privateRegions = [
    current.locator(":scope > header > div > span"), current.locator(":scope > header > div > p"),
    current.locator("code, input, textarea"), current.getByLabel("任务事件", { exact: true }),
    current.getByLabel("任务结果", { exact: true }), gate.getByText(/^固定文稿版本 #/)
  ];
  // CSS redaction follows tall mobile content when screenshot capture scrolls the element.
  try {
    for (const region of privateRegions) await region.evaluateAll(elements => {
      for (const element of elements) element.setAttribute("data-e2e-approval-redaction", "");
    });
    await current.screenshot({
      path: testInfo.outputPath(name), animations: "disabled",
      style: ".topbar, [data-e2e-approval-redaction], [data-e2e-approval-redaction] * { visibility: hidden !important; }"
    });
  } finally {
    await current.locator("[data-e2e-approval-redaction]").evaluateAll(elements => {
      for (const element of elements) element.removeAttribute("data-e2e-approval-redaction");
    });
  }
}

for (const viewport of exportViewports) {
  test.describe(`real plan approvals ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });

    test("saved root and intermediate approvals survive pause, resume and refresh", async ({ page }, testInfo) => {
      test.setTimeout(150_000);
      expect(process.env.RESEARCH_PLANNER_MODE).toBe("deterministic");
      expect(process.env.RESEARCH_EXECUTOR_MODE).toBe("deterministic");
      const database = await openExportDatabase();
      const { db, schema: s } = database;
      const marker = `e2e-approvals-${randomUUID()}`;
      let accounts: ExportAccount[] = [];
      let runId: string | undefined;
      let summary: SafeSummary | undefined;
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
      const current = page.getByLabel("当前任务", { exact: true });
      const gate = current.getByLabel("节点人工确认", { exact: true });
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
        await page.getByLabel("文稿名称", { exact: true }).fill("Synthetic approval manuscript");
        const creatingManuscript = page.waitForResponse((response) => procedureNames(response).includes("researchManuscripts.create"));
        await page.getByRole("button", { name: "创建第一份文稿", exact: true }).click();
        const created = await readExportResponse<{ id: number }>(await creatingManuscript, "researchManuscripts.create");
        const manuscript = async () => exportSuccess(await browserExportQuery<ManuscriptView>(page, "researchManuscripts.byId", {
          projectId: project.id, manuscriptId: created.id
        }));
        const initial = await manuscript();
        await mutate(page, "researchManuscripts.commitRevision", {
          projectId: project.id, manuscriptId: created.id, manuscriptVersion: initial.version,
          baseRevisionId: initial.currentRevision.id, idempotencyKey: randomUUID(), changeSummary: "Synthetic approval baseline",
          sections: initial.sections.map((section) => ({
            sectionKey: section.sectionKey, heading: section.heading, level: section.level, sortOrder: section.sortOrder,
            content: "Synthetic confirmed baseline. Node approvals never directly replace this manuscript revision."
          }))
        });
        const original = await manuscript();
        expect(original.currentRevision.revisionNo).toBe(2);
        const fingerprint = await manuscriptFingerprint(database, created.id);

        const configureAndStart = async (suffix: string) => {
          await page.goto("/agent");
          await page.getByRole("combobox", { name: "论文项目", exact: true }).selectOption(String(project.id));
          await page.getByRole("combobox", { name: "文稿", exact: true }).selectOption(String(created.id));
          await expect(page.getByText(`将固定输入 revision #${original.currentRevision.id}`, { exact: true })).toBeVisible();
          await page.getByLabel("任务目标", { exact: true }).fill(`Synthetic plan approval ${suffix}: organize the baseline and state evidence gaps.`);
          const creatingPlan = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.create"));
          await page.getByRole("button", { name: "生成可审阅计划", exact: true }).click();
          const draft = await readExportResponse<PlanView>(await creatingPlan, "researchPlans.create");
          expect(draft.plan.currentVersion).toMatchObject({ status: "draft", versionNo: 1, plannerSource: "deterministic" });
          const [parent] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, draft.plan.currentVersion.id));
          expect(Boolean(parent)).toBe(true);
          const originalPlan = validateResearchPlan(parent!.planJson);
          expect(originalPlan.topologicalOrder).toEqual(["retrieve", "analyze", "draft", "review"]);
          expect(originalPlan.plan.budget.maxTokens).toBe(20_000);
          const approval = page.getByLabel("研究计划审批", { exact: true });
          const policy = approval.getByRole("group", { name: "计划执行前确认设置", exact: true });
          await expect(policy.getByRole("checkbox")).toHaveCount(4);
          const required = ["retrieve", "analyze", "review"];
          for (const node of originalPlan.plan.nodes) {
            const checkbox = policy.getByRole("checkbox", { name: `${node.title}执行前确认`, exact: true });
            if (node.key === "review") {
              await expect(checkbox).toBeChecked();
              await expect(checkbox).toBeDisabled();
            } else {
              await expect(checkbox).not.toBeChecked();
              if (required.includes(node.key)) await checkbox.check();
            }
          }
          await expect(approval.getByRole("button", { name: "批准并锁定 v1", exact: true })).toBeDisabled();
          await expectNoOverflow(page, policy);
          const saving = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.setApprovalPolicy"));
          await policy.getByRole("button", { name: "保存确认设置", exact: true }).click();
          const savedResponse = await saving;
          expect(procedureInput(savedResponse.request(), "researchPlans.setApprovalPolicy")).toMatchObject({
            projectId: project.id, planId: draft.plan.id, expectedPlanVersion: draft.plan.version,
            parentVersionId: draft.plan.currentVersion.id, parentContentHash: draft.plan.currentVersion.contentHash,
            requiredNodeKeys: [...required].sort()
          });
          const saved = await readExportResponse<PlanView>(savedResponse, "researchPlans.setApprovalPolicy");
          expect(saved.created).toBe(true);
          expect(saved.plan).toMatchObject({ id: draft.plan.id, version: draft.plan.version + 1,
            currentVersion: { status: "draft", versionNo: 2 } });
          const [child] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, saved.plan.currentVersion.id));
          expect(Boolean(child)).toBe(true);
          const expectedPlan = { ...originalPlan.plan, nodes: originalPlan.plan.nodes.map(node => ({
            ...node, requiresUserApproval: required.includes(node.key)
          })) };
          expect(child!.planJson).toEqual(expectedPlan);
          expect(child!.topologicalOrder).toEqual(parent!.topologicalOrder);
          expect(child!.parentVersionId).toBe(parent!.id);
          expect(child!.contentHash).toBe(validateResearchPlan(expectedPlan).contentHash);
          expect(child!.contentHash).not.toBe(parent!.contentHash);
          expect((await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, parent!.id)))[0]).toEqual(parent);
          await page.reload();
          await expect(approval.getByText("研究计划 v2", { exact: true })).toBeVisible();
          for (const node of expectedPlan.nodes) {
            const checkbox = policy.getByRole("checkbox", { name: `${node.title}执行前确认`, exact: true });
            if (required.includes(node.key)) await expect(checkbox).toBeChecked();
            else await expect(checkbox).not.toBeChecked();
          }
          const approving = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.decide"));
          await approval.getByRole("button", { name: "批准并锁定 v2", exact: true }).click();
          expect((await readExportResponse<PlanView>(await approving, "researchPlans.decide")).plan.currentVersion)
            .toMatchObject({ id: child!.publicId, contentHash: child!.contentHash, status: "approved" });
          await expect(policy.getByRole("checkbox", { name: "检索与冻结证据执行前确认", exact: true })).toBeDisabled();
          await expect(approval.getByRole("checkbox", { name: /^同意将本任务/ })).toHaveCount(0);
          const starting = page.waitForResponse((response) => procedureNames(response).includes("researchPlans.startRun"));
          await approval.getByRole("button", { name: "按 v2 启动（未绑定上下文包）", exact: true }).click();
          runId = (await readExportResponse<{ run: RunView }>(await starting, "researchPlans.startRun")).run.id;
          const [run] = await db.select({ id: s.agentRuns.id, state: s.agentRuns.state }).from(s.agentRuns).where(eq(s.agentRuns.publicId, runId));
          expect(Boolean(run)).toBe(true);
          expect(run!.state).toMatchObject({ researchExecution: { mode: "deterministic" } });
          return { run: run!, plan: expectedPlan, parent: parent!, savedVersion: child! };
        };

        const nodesFor = (id: number) => db.select().from(s.researchPlanNodeRuns)
          .where(eq(s.researchPlanNodeRuns.runId, id)).orderBy(asc(s.researchPlanNodeRuns.ordinal));
        const commandsFor = (id: number) => db.select({
          id: s.agentRunCommands.id, publicId: s.agentRunCommands.publicId, nodeRunId: s.agentRunCommands.nodeRunId,
          type: s.agentRunCommands.commandType, status: s.agentRunCommands.status, actorId: s.agentRunCommands.actorId,
          requestKey: s.agentRunCommands.requestKey, safeResult: s.agentRunCommands.safeResult,
          expectedNodeVersion: s.agentRunCommands.expectedNodeVersion, expectedRunVersion: s.agentRunCommands.expectedRunVersion
        }).from(s.agentRunCommands).where(eq(s.agentRunCommands.runId, id)).orderBy(asc(s.agentRunCommands.id));
        const expectNoModelUsage = async (id: number) => {
          expect(await db.select({ id: s.agentRunSteps.id }).from(s.agentRunSteps)
            .where(and(eq(s.agentRunSteps.runId, id), eq(s.agentRunSteps.kind, "research_model")))).toEqual([]);
          for (const node of await nodesFor(id)) {
            expect([node.usedInputTokens, node.usedOutputTokens, node.usedCostMicros]).toEqual([0, 0, 0]);
          }
          expect((await status()).researchBudget).toMatchObject({
            mode: "deterministic", inputTokens: 0, outputTokens: 0, costMicros: 0, unknownCalls: 0
          });
        };
        const waitAtNode = async (setup: Awaited<ReturnType<typeof configureAndStart>>, key: string, step: number) => {
          const spec = setup.plan.nodes.find(node => node.key === key)!;
          await expect.poll(async () => (await status()).planNodes.find(node => node.key === key)?.status, { timeout: 20_000 })
            .toBe("waiting_for_user");
          await expect(current.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible();
          await expect(gate).toContainText(`即将执行「${spec.title}」`);
          const live = await status();
          expect(live).toMatchObject({ status: "waiting_for_user", currentStep: step, toolCallCount: 0, answer: null });
          const node = live.planNodes.find(item => item.key === key)!;
          expect(node).toMatchObject({ attempt: 0, outputHash: null, usedInputTokens: 0, usedOutputTokens: 0, usedCostMicros: 0 });
          expect(node.approvalContext).toMatchObject({
            nodeTitle: spec.title, nodeKind: spec.kind, instruction: spec.instructions,
            frozenInput: { revisionId: original.currentRevision.id, sourceSnapshotCount: 0 }
          });
          const context = node.approvalContext!;
          expect(context.approvalHash).toMatch(/^[a-f0-9]{64}$/);
          expect(context.inputs.map(input => input.nodeKey)).toEqual(spec.dependsOn);
          await expect(gate).toContainText(`步骤要求：${spec.instructions}`);
          await expect(gate).toContainText(`固定文稿版本 #${original.currentRevision.id} · 资料快照 0 份`);
          const dbNodes = await nodesFor(setup.run.id);
          for (const input of context.inputs) {
            const upstream = dbNodes.find(item => item.nodeKey === input.nodeKey)!;
            expect(upstream.status).toBe("succeeded");
            expect(input.outputHash).toBe(upstream.outputHash);
            expect(Boolean(input.preview)).toBe(true);
            expect(upstream.outputContent?.startsWith(input.preview)).toBe(true);
            expect(input.truncated).toBe(upstream.outputContent!.length > input.preview.length);
            const preview = gate.getByLabel(`上游输入 ${input.title}`, { exact: true });
            await expect(preview).toContainText(input.preview);
            await expect(preview).toContainText(input.outputHash);
            await expectNoOverflow(page, preview);
          }
          if (!context.inputs.length) {
            expect(context).toMatchObject({ upstreamTitle: "", upstreamOutputHash: null, preview: "" });
            await expect(gate).toContainText("此步骤没有上游输出，将使用固定文稿版本及资料。");
            for (const item of dbNodes) expect(item).toMatchObject({ attempt: 0, outputHash: null, outputContent: null });
          } else {
            expect(context.upstreamOutputHash).toBe(context.inputs.at(-1)!.outputHash);
            expect(context.preview).toBe(context.inputs.at(-1)!.preview);
          }
          const [dbRun] = await db.select({ status: s.agentRuns.status, step: s.agentRuns.currentStep,
            leaseOwner: s.agentRuns.leaseOwner, leaseExpiresAt: s.agentRuns.leaseExpiresAt })
            .from(s.agentRuns).where(eq(s.agentRuns.id, setup.run.id));
          expect(dbRun).toEqual({ status: "waiting_for_user", step, leaseOwner: null, leaseExpiresAt: null });
          await expectNoModelUsage(setup.run.id);
          expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
          await expectNoOverflow(page, gate);
          return { live, node, context, dbNodes };
        };
        const approveNode = async (review = false) => {
          const deciding = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.decideNode"));
          await gate.getByRole("button", { name: review ? "批准并继续复核" : "批准并执行此步骤", exact: true }).click();
          await readExportResponse(await deciding, "agentRuns.decideNode");
        };

        if (viewport.width === 390) {
          const rejected = await configureAndStart("root rejection");
          await waitAtNode(rejected, "retrieve", 0);
          await gate.getByLabel("拒绝理由（拒绝时必填）", { exact: true }).fill("Synthetic root rejection: do not execute this plan.");
          await gate.getByRole("button", { name: "拒绝并终止任务", exact: true }).click();
          const rejection = page.getByRole("alertdialog", { name: "拒绝节点并终止本轮任务", exact: true });
          const rejecting = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.decideNode"));
          await rejection.getByRole("button", { name: "确认拒绝并终止", exact: true }).click();
          await readExportResponse(await rejecting, "agentRuns.decideNode");
          await expect(current.getByRole("heading", { name: "已取消", exact: true })).toBeVisible();
          expect(await status()).toMatchObject({ status: "cancelled", currentStep: 0, answer: null });
          const cancelledNodes = await nodesFor(rejected.run.id);
          for (const node of cancelledNodes) expect(node).toMatchObject({ status: "cancelled", attempt: 0, outputHash: null, outputContent: null });
          await expectNoModelUsage(rejected.run.id);
          const commands = await commandsFor(rejected.run.id);
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({ type: "reject_node", status: "applied", actorId: actor.id });
          expect(commands[0]!.nodeRunId).toBe(cancelledNodes.find(node => node.nodeKey === "retrieve")!.id);
          await page.reload();
          await expect(current.getByRole("heading", { name: "已取消", exact: true })).toBeVisible();
          expect(await nodesFor(rejected.run.id)).toEqual(cancelledNodes);
          expect(await commandsFor(rejected.run.id)).toEqual(commands);
          expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        }

        const setup = await configureAndStart("complete approval chain");
        await waitAtNode(setup, "retrieve", 0);
        expect(await commandsFor(setup.run.id)).toHaveLength(0);
        await captureCurrent(page, testInfo, `approvals-root-${viewport.width}.png`);
        await approveNode();
        const analyzing = await waitAtNode(setup, "analyze", 1);
        const pausing = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.pause"));
        await current.getByRole("button", { name: "暂停任务", exact: true }).click();
        await page.getByRole("alertdialog", { name: "暂停科研 Agent 任务", exact: true })
          .getByRole("button", { name: "确认暂停", exact: true }).click();
        await readExportResponse(await pausing, "agentRuns.pause");
        await expect(current.getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
        expect(await nodesFor(setup.run.id)).toEqual(analyzing.dbNodes);
        expect((await status()).planNodes.find(node => node.key === "analyze")).toMatchObject({
          status: "waiting_for_user", attempt: 0, outputHash: null, approvalContext: analyzing.context
        });
        const resuming = page.waitForResponse((response) => procedureNames(response).includes("agentRuns.resume"));
        await current.getByRole("button", { name: "恢复任务", exact: true }).click();
        await page.getByRole("alertdialog", { name: "恢复科研 Agent 任务", exact: true })
          .getByRole("button", { name: "确认恢复", exact: true }).click();
        await readExportResponse(await resuming, "agentRuns.resume");
        const resumed = await waitAtNode(setup, "analyze", 1);
        expect(resumed.dbNodes).toEqual(analyzing.dbNodes);
        expect(resumed.context).toEqual(analyzing.context);
        expect((await commandsFor(setup.run.id)).map(command => command.type)).toEqual(["approve_node", "pause", "resume"]);
        await approveNode();
        await waitAtNode(setup, "review", 3);
        await approveNode(true);
        await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 20_000 });
        const completed = await status();
        expect(completed).toMatchObject({ status: "completed", currentStep: 4, toolCallCount: 0 });
        expect(Boolean(completed.answer?.trim())).toBe(true);
        expect(completed.planNodes.map(node => [node.key, node.status, node.attempt])).toEqual([
          ["retrieve", "succeeded", 1], ["analyze", "succeeded", 1], ["draft", "succeeded", 1], ["review", "succeeded", 1]
        ]);
        await expectNoModelUsage(setup.run.id);
        const completedNodes = await nodesFor(setup.run.id);
        const commands = await commandsFor(setup.run.id);
        expect(commands.map(command => command.type)).toEqual(["approve_node", "pause", "resume", "approve_node", "approve_node"]);
        expect(commands.every(command => command.status === "applied" && command.actorId === actor.id)).toBe(true);
        expect(new Set(commands.map(command => command.requestKey)).size).toBe(5);
        expect(commands.filter(command => command.type === "approve_node")
          .map(command => completedNodes.find(node => node.id === command.nodeRunId)?.nodeKey)).toEqual(["retrieve", "analyze", "review"]);
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        expect((await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, setup.parent.id)))[0]).toEqual(setup.parent);
        const [approvedVersion] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, setup.savedVersion.id));
        expect(approvedVersion).toMatchObject({ status: "approved", planJson: setup.plan,
          contentHash: setup.savedVersion.contentHash, decidedBy: actor.id });
        expect(approvedVersion!.decisionKey).toMatch(/^[a-f0-9-]{36}$/);
        expect(approvedVersion!.decidedAt).toBeInstanceOf(Date);
        await page.reload();
        await expect(current.getByRole("heading", { name: "已完成", exact: true })).toBeVisible();
        expect((await status()).planNodes.map(node => [node.key, node.status, node.attempt]))
          .toEqual(completed.planNodes.map(node => [node.key, node.status, node.attempt]));
        expect(await commandsFor(setup.run.id)).toEqual(commands);
        expect(await nodesFor(setup.run.id)).toEqual(completedNodes);
        expect((await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, setup.savedVersion.id)))[0])
          .toEqual(approvedVersion);
        expect(await manuscriptFingerprint(database, created.id)).toEqual(fingerprint);
        expect(digest((await status()).answer ?? "")).toBe(digest(completed.answer!));
        await captureCurrent(page, testInfo, `approvals-completed-${viewport.width}.png`);
        expect(externalRequests).toBe(0);
        expect(pageErrorCount).toBe(0);
        summary = { width: viewport.width, completedRuns: 1, rejectedRuns: viewport.width === 390 ? 1 : 0,
          approvalDecisions: 3, rejectionDecisions: viewport.width === 390 ? 1 : 0, pauseCommands: 1, resumeCommands: 1,
          modelCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, fixtureCleaned: false };
      } finally {
        try {
          if (accounts.length) {
            const runs = await db.select({ publicId: s.agentRuns.publicId, status: s.agentRuns.status }).from(s.agentRuns)
              .where(inArray(s.agentRuns.userId, accounts.map(account => account.id)));
            for (const run of runs) {
              if (!["completed", "failed", "cancelled", "partial"].includes(run.status) && !page.isClosed()) {
                await mutate(page, "agentRuns.cancel", { id: run.publicId });
              }
            }
          }
        } finally {
          try {
            await page.close();
            await cleanup(database, accounts);
            if (summary) summary.fixtureCleaned = true;
          } finally { await database.pool.end(); }
        }
      }
      if (summary) testInfo.annotations.push({ type: "plan-approvals-summary", description: JSON.stringify(summary) });
    });
  });
}
