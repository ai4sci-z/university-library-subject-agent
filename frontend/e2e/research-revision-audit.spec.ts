import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, inArray } from "drizzle-orm";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, readExportResponse,
  type ExportAccount
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>;
type RevisionDetail = Outputs["researchRevisions"]["byId"];
const evidenceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/revision-audit-browser-20260917");
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const unavailable = "研究修订服务暂时不可用";
const modes = [
  { name: "desktop1280", viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
] as const;
const operations = [
  { name: "cancel", procedure: "researchRevisions.cancel", action: "research_revision.cancel" },
  { name: "decide", procedure: "researchRevisions.decidePatch", action: "research_revision.patch_decide" },
  { name: "finalize", procedure: "researchRevisions.finalize", action: "research_revision.finalize_proposal" }
] as const;

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.REVISION_AUDIT_BROWSER_SLOT !== "authorized", "Explicit 5190/8790 revision browser slot required");
test.describe.configure({ retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });
let backendPool: { end(): Promise<void> } | undefined;
test.afterAll(async () => { await backendPool?.end(); });

for (const mode of modes) for (const operation of operations) {
  test(`Q59 revision ${operation.name} audit failure rolls back and UI retries ${mode.name}`, async ({ browser }, testInfo) => {
    test.setTimeout(90_000);
    const runName = process.env.REVISION_AUDIT_BROWSER_RUN ?? "local";
    expect(runName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    const controlRoot = process.env.REVISION_AUDIT_RUN_DIRECTORY;
    expect(controlRoot, "Private launcher control directory required").toBeTruthy();
    const marker = `${mode.name}-${operation.name}`;
    const evidenceDir = resolve(evidenceRoot, runName);
    const database = await openExportDatabase();
    const { db, schema } = database;
    // Import product code only after the exact isolated environment guard has passed.
    const runtime = await import("../../backend/src/api/root");
    const client = await import("../../backend/src/db/client");
    backendPool = client.pool;
    const drizzle = await import("drizzle-orm");
    const helpers = await import("../../backend/tests/fixtures/research-revision-test-fixture");
    const store = await import("../../backend/src/lib/research-revision-store");
    const contract = await import("../../backend/src/lib/research-revision-contract");
    const accounts: ExportAccount[] = [];
    const screenshots: Array<{ file: string; sha256: string }> = [];
    const checks: Record<string, unknown> = {};
    let fixture: Awaited<ReturnType<typeof helpers.createResearchRevisionFixture>> | undefined;
    let context: BrowserContext | undefined;
    let pageErrors = 0;
    let externalRequests = 0;
    let sequenceComplete = false;
    const activate = (control: Locator) => mode.hasTouch ? control.tap() : control.click();
    const capture = async (page: Page, region: Locator, name: string) => {
      await page.evaluate(async () => { await document.fonts.ready; });
      await region.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      const file = `${marker}-${name}.png`;
      await page.screenshot({ path: resolve(evidenceDir, file), animations: "disabled" });
      screenshots.push({ file, sha256: hash(await readFile(resolve(evidenceDir, file))) });
    };
    const snapshot = async () => {
      const projectId = fixture!.project.id;
      return {
        jobs: await db.select().from(schema.researchRevisionJobs).where(eq(schema.researchRevisionJobs.projectId, projectId)).orderBy(schema.researchRevisionJobs.id),
        sets: await db.select().from(schema.researchRevisionPatchSets).where(eq(schema.researchRevisionPatchSets.projectId, projectId)).orderBy(schema.researchRevisionPatchSets.id),
        items: await db.select().from(schema.researchRevisionPatchItems).where(eq(schema.researchRevisionPatchItems.projectId, projectId)).orderBy(schema.researchRevisionPatchItems.id),
        decisions: await db.select().from(schema.researchRevisionPatchDecisions).where(eq(schema.researchRevisionPatchDecisions.projectId, projectId)).orderBy(schema.researchRevisionPatchDecisions.id),
        proposals: await db.select().from(schema.manuscriptProposals).where(eq(schema.manuscriptProposals.projectId, projectId)).orderBy(schema.manuscriptProposals.id),
        proposalSections: await db.select().from(schema.manuscriptProposalSections).where(eq(schema.manuscriptProposalSections.projectId, projectId)).orderBy(schema.manuscriptProposalSections.id),
        manuscripts: await db.select().from(schema.researchManuscripts).where(eq(schema.researchManuscripts.projectId, projectId)).orderBy(schema.researchManuscripts.id),
        revisions: await db.select().from(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.projectId, projectId)).orderBy(schema.manuscriptRevisions.id),
        sections: await db.select().from(schema.manuscriptSections).where(eq(schema.manuscriptSections.projectId, projectId)).orderBy(schema.manuscriptSections.id),
        audits: await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, accounts.map(account => account.id))).orderBy(schema.auditLogs.id)
      };
    };
    try {
      await mkdir(evidenceDir, { recursive: true });
      accounts.push(...await createExportAccounts(database, `revision-audit-${randomUUID()}`));
      const owner = accounts.find(account => account.role === "user")!;
      fixture = await helpers.createResearchRevisionFixture({ appRouter: runtime.appRouter, db, schema, drizzle,
        ownerId: owner.id, label: "本地合成证据", marker: randomUUID() });
      context = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: mode.viewport,
        hasTouch: mode.hasTouch, isMobile: mode.isMobile, locale: "zh-CN", serviceWorkers: "block",
        storageState: { cookies: [], origins: [] } });
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(15_000);
      // Product HTTP is never mocked; this route only denies non-loopback requests.
      await context.route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
        externalRequests += 1;
        await route.abort("blockedbyclient");
      });
      await context.routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
        externalRequests += 1;
        socket.close();
      });
      const page = await context.newPage();
      page.on("pageerror", () => { pageErrors += 1; });
      await loginExportAccount(page, owner);
      await page.goto(`/research/${fixture.project.id}`);
      const panel = page.getByRole("region", { name: "生成—独立评审—逐项修订", exact: true });
      const detail = panel.getByTestId("research-revision-detail");
      const objective = panel.getByLabel("本次修订目标");
      await panel.getByRole("checkbox", { name: /选择证据：/ }).check();
      await objective.fill("核验本地合成材料的样本数量并保留结论边界");
      const createButton = panel.getByRole("button", { name: "创建生成与独立评审任务", exact: true });
      await expect(createButton).toBeDisabled();
      await panel.getByRole("checkbox", { name: /^确认外发到 / }).check();
      const creating = page.waitForResponse(response => procedureNames(response).includes("researchRevisions.create"));
      await activate(createButton);
      const created = await readExportResponse<Outputs["researchRevisions"]["create"]>(await creating, "researchRevisions.create");
      expect(created.job.status).toBe("queued");
      await expect(detail.getByRole("button", { name: "取消任务", exact: true })).toBeEnabled();
      await expect(objective).toHaveValue("");
      checks.createdViaUi = { status: created.job.status, confirmationRequired: true, disclosureAuditRows:
        (await snapshot()).audits.filter(row => row.action === "research_revision.disclose_create").length };

      let current: RevisionDetail = created;
      if (operation.name !== "cancel") {
        // Materialize synthetic generator/reviewer outputs through the real contract/store.
        // The worker claim is scoped to this job to avoid taking another test's queue entry.
        const job = await store.findResearchRevisionJob(fixture.project.id, created.job.id);
        expect(job?.status).toBe("queued");
        const workerOwner = `browser-fixture-${randomUUID()}`;
        await db.update(schema.researchRevisionJobs).set({ status: "running", phase: "generate", attempt: 1,
          leaseOwner: workerOwner, leaseExpiresAt: new Date(Date.now() + 60_000), heartbeatAt: new Date(),
          startedAt: new Date(), nextAttemptAt: null, version: job!.version + 1
        }).where(eq(schema.researchRevisionJobs.id, job!.id));
        const claimed = await store.findResearchRevisionJob(fixture.project.id, created.job.id);
        const loaded = await store.loadResearchRevisionJobInput(claimed!);
        const evidenceKeys = loaded.evidence.map(item => item.evidenceKey);
        const start = loaded.baseSection.content.indexOf("十个");
        expect(start).toBeGreaterThanOrEqual(0);
        const patchSet = contract.materializeResearchRevisionPatchSet({ baseSection: loaded.baseSection,
          allowedEvidenceKeys: evidenceKeys, output: { summary: "合成生成结果：复核样本数量与表述", patches: [
            { sectionKey: loaded.baseSection.sectionKey, start: 0, end: 4, before: "样本数量", replacement: "样本总数",
              intent: "style", rationale: "合成措辞建议，需人工决定", evidenceKeys },
            { sectionKey: loaded.baseSection.sectionKey, start, end: start + 2, before: "十个", replacement: "十二个",
              intent: "factual", rationale: "授权合成全文记载十二个样本", evidenceKeys }
          ] } });
        const review = contract.materializeResearchRevisionReview({ patchSet, allowedEvidenceKeys: evidenceKeys,
          output: { overall: "revise", summary: "合成独立评审：接受数量更正，保留原术语", findings: [],
            patchReviews: patchSet.patches.map(patch => ({ patchKey: patch.patchKey,
              recommendation: patch.intent === "factual" ? "accept" as const : "reject" as const,
              reason: patch.intent === "factual" ? "与授权合成证据一致" : "原术语足够准确", evidenceKeys })) } });
        expect(await store.beginResearchRevisionReview({ jobId: job!.id, owner: workerOwner })).toBe(true);
        expect(await store.completeResearchRevisionReview({ jobId: job!.id, owner: workerOwner, patchSet, review,
          generatorUsage: { inputTokens: 0, outputTokens: 0, costMicros: 0 },
          reviewerUsage: { inputTokens: 0, outputTokens: 0, costMicros: 0 } })).toBe(true);
        current = exportSuccess(await browserExportQuery<RevisionDetail>(page, "researchRevisions.byId", {
          projectId: fixture.project.id, jobId: created.job.id }));
        expect(current.job.status).toBe("waiting_for_decision");
        await expect(detail.getByTestId(/^research-revision-patch-/)).toHaveCount(2);
        checks.syntheticMaterialization = { strictContract: true, persistedViaStore: true,
          leaseScopedToFixture: true, patchCount: 2, generatorNetworkCalls: 0, reviewerNetworkCalls: 0 };
      }
      const factual = current.patchSet?.items.find(item => item.intent === "factual");
      const style = current.patchSet?.items.find(item => item.intent === "style");
      const styleCard = style ? detail.getByTestId(`research-revision-patch-${style.id}`) : undefined;
      const factualCard = factual ? detail.getByTestId(`research-revision-patch-${factual.id}`) : undefined;
      const rejectReason = "保留已经核对过的原有术语";
      const proposalTitle = "本地合成样本复核待审建议";
      const decideSuccessfully = async (card: Locator, decision: "accept" | "reject") => {
        const response = page.waitForResponse(value => procedureNames(value).includes("researchRevisions.decidePatch"));
        await activate(card.getByRole("button", { name: decision === "accept" ? "接受此补丁" : "拒绝此补丁", exact: true }));
        const result = await readExportResponse<Outputs["researchRevisions"]["decidePatch"]>(await response, "researchRevisions.decidePatch");
        expect(result.idempotent).toBe(false);
        await expect(card.getByText(decision === "accept" ? "已接受" : "已拒绝", { exact: true })).toBeVisible();
        return result;
      };
      if (styleCard) {
        await expect(styleCard.getByRole("button", { name: "拒绝此补丁", exact: true })).toBeDisabled();
        await styleCard.getByLabel("拒绝原因（拒绝时必填）").fill(rejectReason);
      }
      if (operation.name === "finalize") {
        await decideSuccessfully(styleCard!, "reject");
        await decideSuccessfully(factualCard!, "accept");
        await detail.getByLabel("待审建议标题").fill(proposalTitle);
      } else if (operation.name === "cancel") {
        await objective.fill("失败后应保留的下一次修订目标");
      }
      const retainedInput = operation.name === "cancel" ? objective
        : operation.name === "decide" ? styleCard!.getByLabel("拒绝原因（拒绝时必填）") : detail.getByLabel("待审建议标题");
      const retainedValue = await retainedInput.inputValue();
      const commandName = operation.name === "cancel" ? "取消任务"
        : operation.name === "decide" ? "拒绝此补丁" : "汇总已接受补丁并生成待审建议";
      const command = (operation.name === "decide" ? styleCard! : detail).getByRole("button", { name: commandName, exact: true });
      const beforeFailure = await snapshot();
      const arm = resolve(controlRoot!, "fail-next-audit.json");
      await writeFile(arm, JSON.stringify({ actorId: owner.id, action: operation.action, targetId: created.job.id,
        marker }), { mode: 0o600, flag: "wx" });
      const pendingFailure = page.waitForResponse(response => procedureNames(response).includes(operation.procedure));
      await activate(command);
      const response = await pendingFailure;
      const payload = await response.json();
      const index = procedureNames(response).indexOf(operation.procedure);
      const envelope = Array.isArray(payload) ? payload[index] : payload;
      const afterFailure = await snapshot();
      await expect(detail.getByRole("alert")).toContainText(unavailable);
      const inputRetained = await retainedInput.inputValue().then(value => value === retainedValue).catch(() => false);
      checks.auditFailure = { status: response.status(), code: envelope.error?.data?.code ?? null,
        feedbackVisible: true, inputRetained, beforeSha256: hash(JSON.stringify(beforeFailure)),
        afterSha256: hash(JSON.stringify(afterFailure)), businessAndAuditUnchanged: JSON.stringify(beforeFailure) === JSON.stringify(afterFailure),
        jobStatusBefore: beforeFailure.jobs[0]?.status, jobStatusAfter: afterFailure.jobs[0]?.status,
        patchDecisionRowsBefore: beforeFailure.decisions.length, patchDecisionRowsAfter: afterFailure.decisions.length,
        proposalRowsBefore: beforeFailure.proposals.length, proposalRowsAfter: afterFailure.proposals.length };
      await capture(page, detail, "audit-failure");
      expect(response.status()).toBe(500);
      expect(envelope.error?.data?.code).toBe("INTERNAL_SERVER_ERROR");
      expect(envelope.error?.message).toBe(unavailable);
      expect(afterFailure).toEqual(beforeFailure);
      await expect(retainedInput).toHaveValue(retainedValue);
      await expect(command).toBeEnabled();
      const pendingRetry = page.waitForResponse(value => procedureNames(value).includes(operation.procedure));
      await activate(command);
      const recovered = await readExportResponse<Outputs["researchRevisions"]["cancel"] | Outputs["researchRevisions"]["decidePatch"] | Outputs["researchRevisions"]["finalize"]>(await pendingRetry, operation.procedure);
      await expect(detail.getByRole("alert")).toHaveCount(0);
      const afterRetry = await snapshot();
      expect(afterRetry.audits.filter(row => row.action === operation.action)).toHaveLength(
        beforeFailure.audits.filter(row => row.action === operation.action).length + 1);
      expect(afterRetry.manuscripts).toEqual(beforeFailure.manuscripts);
      expect(afterRetry.revisions).toEqual(beforeFailure.revisions);
      expect(afterRetry.sections).toEqual(beforeFailure.sections);
      checks.retry = { realUiCommand: true, newRequestSucceeded: true, status: recovered.job.status,
        auditDelta: 1, originalInputUsed: true, currentManuscriptUnchanged: true };
      if (operation.name === "cancel") {
        expect(recovered.job.status).toBe("cancelled");
        await expect(detail).toContainText("任务已取消，未生成补丁");
        await expect(detail.getByRole("button", { name: "取消任务", exact: true })).toHaveCount(0);
        await expect(objective).toHaveValue(retainedValue);
        await capture(page, detail, "retry-cancelled");
      } else {
        if (operation.name === "decide") {
          await expect(styleCard!.getByText("已拒绝", { exact: true })).toBeVisible();
          expect(afterRetry.decisions.at(-1)?.reason).toBe(rejectReason);
          await decideSuccessfully(factualCard!, "accept");
          await detail.getByLabel("待审建议标题").fill(proposalTitle);
          const pendingFinalize = page.waitForResponse(value => procedureNames(value).includes("researchRevisions.finalize"));
          await activate(detail.getByRole("button", { name: "汇总已接受补丁并生成待审建议", exact: true }));
          await readExportResponse(await pendingFinalize, "researchRevisions.finalize");
        }
        const proposal = page.getByRole("dialog", { name: "审阅持久建议", exact: true });
        await expect(proposal).toContainText(proposalTitle);
        const finalized = await snapshot();
        expect(finalized.proposals).toHaveLength(1);
        expect(finalized.proposals[0]).toMatchObject({ status: "pending", title: proposalTitle, acceptedRevisionId: null });
        expect(finalized.proposalSections).toHaveLength(1);
        expect(finalized.proposalSections[0]?.content).toBe("样本数量为十二个。");
        expect(finalized.manuscripts).toEqual(beforeFailure.manuscripts);
        expect(finalized.revisions).toEqual(beforeFailure.revisions);
        await capture(page, proposal, "pending-proposal");
        const pendingAccept = page.waitForResponse(value => procedureNames(value).includes("researchProposals.accept"));
        await activate(proposal.getByRole("button", { name: "接受并创建新版本", exact: true }));
        await readExportResponse(await pendingAccept, "researchProposals.accept");
        await expect(page.getByText(/^当前版本 v3 · [0-9a-f]{12}…$/)).toBeVisible();
        const accepted = await snapshot();
        expect(accepted.proposals[0]?.status).toBe("accepted");
        expect(accepted.manuscripts[0]?.currentRevisionId).toBe(accepted.proposals[0]?.acceptedRevisionId);
        expect(accepted.revisions).toHaveLength(beforeFailure.revisions.length + 1);
        expect(accepted.sections.at(-1)?.content).toBe("样本数量为十二个。");
        checks.humanPublication = { onePendingProposal: true, acceptedPatchApplied: true, rejectedPatchExcluded: true,
          beforeManualAcceptRevisionUnchanged: true, oneRevisionAddedAfterUiAccept: true };
      }
      await page.reload();
      await expect(page.getByText(operation.name === "cancel" ? /^当前版本 v2 · [0-9a-f]{12}…$/ : /^当前版本 v3 · [0-9a-f]{12}…$/)).toBeVisible();
      await expect(panel.getByTestId(`research-revision-job-${created.job.id}`)).toContainText(operation.name === "cancel" ? "已取消" : "已生成待审建议");
      await capture(page, panel, "reloaded");
      checks.reload = { expectedJobStatusVisible: true, expectedRevisionVisible: true };
      expect(externalRequests).toBe(0);
      expect(pageErrors).toBe(0);
      sequenceComplete = true;
    } finally {
      const errors: unknown[] = [];
      const cleanup = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { errors.push(error); } };
      await cleanup(() => unlink(resolve(controlRoot!, "fail-next-audit.json")).catch(error => { if (error.code !== "ENOENT") throw error; }));
      await cleanup(async () => { await context?.close(); });
      if (fixture) await cleanup(() => helpers.cleanupResearchRevisionFixtures({ appRouter: runtime.appRouter, db, schema, drizzle,
        projectIds: [fixture!.project.id], userIds: [] }));
      if (fixture) await cleanup(async () => { expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
        .where(eq(schema.researchProjects.id, fixture!.project.id))).toEqual([]); });
      await cleanup(() => removeExportAccounts(database, accounts));
      await cleanup(() => database.pool.end());
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(resolve(evidenceDir, `${marker}-summary.json`), `${JSON.stringify({
        operation: operation.name, mode: mode.name, viewport: mode.viewport, hasTouch: mode.hasTouch, isMobile: mode.isMobile,
        sequenceComplete, assertionErrorsBeforeCleanup: testInfo.errors.length, realApiAndDatabase: true,
        productHttpMockCount: 0, localUiLogin: true, syntheticAccountsOnly: true,
        sourceLineageViaExistingFixture: true, objectBytesNotReadOrWritten: true,
        syntheticModelOutputs: operation.name !== "cancel", actualModelGenerationTested: false,
        modelWorkerLeaseSeeded: operation.name !== "cancel", realWorkerClaimTested: false,
        sqlAuditFailureInjectedInPrivateApi: true, sqlInterleavingProvenHere: false,
        pageErrors, browserExternalRequests: externalRequests, checks, screenshots,
        cleanupErrors: errors.length, fixtureRowsRemoved: errors.length === 0, globalForeignKeysDisabled: false
      }, null, 2)}\n`);
      if (errors.length) throw new AggregateError(errors, "Revision browser fixture cleanup failed");
    }
  });
}
