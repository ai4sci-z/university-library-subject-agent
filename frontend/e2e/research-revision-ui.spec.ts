import { expect, test, type Page, type Route } from "@playwright/test";

const NOW = "2026-08-12T10:00:00.000Z";
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const PATCH_A = "22222222-2222-4222-8222-222222222222";
const PATCH_B = "33333333-3333-4333-8333-333333333333";
const GENERATOR = "deepseek-v4-flash";
const REVIEWER = "deepseek-v4-flash-thinking";

function procedureInput(route: Route, index: number): Record<string, unknown> {
  try {
    const request = route.request();
    const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    let value: unknown = parsed[String(index)] ?? parsed;
    for (let depth = 0; depth < 3; depth += 1) {
      if (!value || typeof value !== "object" || !("json" in value)) break;
      value = (value as { json?: unknown }).json;
    }
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function installResearchRevisionUiApi(page: Page, options: { failAfterCreate?: boolean } = {}) {
  let created = false;
  let finalized = false;
  let proposalAccepted = false;
  let revoked = false;
  let jobVersion = 3;
  let patchSetVersion = 1;
  const decisions = new Map<string, "pending" | "accept" | "reject">([[PATCH_A, "pending"], [PATCH_B, "pending"]]);

  const manuscript = () => ({
    id: 50, projectId: 10, title: "研究修订测试文稿", status: "active", currentRevisionId: proposalAccepted ? 71 : 70,
    version: proposalAccepted ? 5 : 4, archivedAt: null, createdAt: NOW, updatedAt: NOW,
    currentRevision: {
      id: proposalAccepted ? 71 : 70, projectId: 10, manuscriptId: 50, parentRevisionId: proposalAccepted ? 70 : 69,
      revisionNo: proposalAccepted ? 2 : 1, contentHash: (proposalAccepted ? "d" : "a").repeat(64),
      idempotencyKey: proposalAccepted ? "accepted-revision" : "base-revision", changeSummary: proposalAccepted ? "人工接受生成—评审建议" : "初始版本",
      createdBy: 900001, createdAt: NOW,
    },
    sections: [{
      id: proposalAccepted ? 81 : 80, projectId: 10, manuscriptId: 50, revisionId: proposalAccepted ? 71 : 70,
      sectionKey: "introduction", heading: "引言", level: 1, sortOrder: 0,
      content: proposalAccepted ? "修订后的论证更清楚，并保留证据边界。" : "原始论证需要补充局限。", contentHash: (proposalAccepted ? "e" : "b").repeat(64),
    }],
  });

  const job = () => ({
    id: JOB_ID, projectId: 10, manuscriptId: 50, baseRevisionId: 70, targetSectionId: 80, targetSectionKey: "introduction",
    baseRevisionHash: "a".repeat(64), baseSectionHash: "b".repeat(64), evidenceSetHash: "c".repeat(64),
    objective: "补充局限并让论证与证据衔接更清楚", status: revoked ? "stale" : options.failAfterCreate && created ? "failed" : finalized ? "completed" : "waiting_for_decision", phase: revoked ? "invalidated" : options.failAfterCreate && created ? "finalize" : finalized ? "finalize" : "decide",
    version: jobVersion, attempt: 1, maxAttempts: 2,
    generator: { modelAlias: GENERATOR, promptVersion: "research-revision-generator-v1" },
    reviewer: { modelAlias: REVIEWER, promptVersion: "research-revision-reviewer-v1" },
    schemaContractVersion: "research-revision.v1", rubricVersion: "research-revision-rubric.v1",
    processingPolicyVersion: "research-revision-external-processing-v1",
    usage: { inputTokens: 420, outputTokens: 180, costMicros: 800 }, outputProposalId: finalized ? 901 : null,
    startedAt: NOW, completedAt: finalized ? NOW : null, createdAt: NOW, updatedAt: NOW,
  });

  const patchSet = () => {
    const accepted = [...decisions.values()].filter((decision) => decision === "accept").length;
    const rejected = [...decisions.values()].filter((decision) => decision === "reject").length;
    return {
      id: "44444444-4444-4444-8444-444444444444", status: finalized ? "finalized" : "pending_decision", version: patchSetVersion,
      generatorSummary: "生成器提出两项有证据边界的局部补丁。", patchSetHash: "4".repeat(64),
      reviewOverall: "revise", reviewerSummary: "独立评审建议接受局限说明，拒绝未经充分支持的扩张表述。", reviewHash: "5".repeat(64),
      counts: { patches: 2, decided: accepted + rejected, accepted, rejected },
      items: [
        {
          id: PATCH_A, patchKey: "patch-limit", ordinal: 0, range: { start: 0, end: 12 }, before: "原始论证需要补充局限。", beforeHash: "6".repeat(64),
          replacement: "现有证据仅支持特定语境下的结论，仍需说明样本与外推限制。", replacementHash: "7".repeat(64), intent: "补充局限", rationale: "避免过度外推",
          reviewerRecommendation: "accept", reviewerReason: "与证据边界一致", decision: decisions.get(PATCH_A), version: decisions.get(PATCH_A) === "pending" ? 1 : 2,
          findings: [{ severity: "medium", category: "scope", message: "保留适用范围限定", evidenceKeys: ["evidence-1"] }],
        },
        {
          id: PATCH_B, patchKey: "patch-claim", ordinal: 1, range: { start: 12, end: 14 }, before: "。", beforeHash: "8".repeat(64),
          replacement: "，并证明其适用于所有场景。", replacementHash: "9".repeat(64), intent: "扩张结论", rationale: "增强语气",
          reviewerRecommendation: "reject", reviewerReason: "当前证据不足以支持普遍结论", decision: decisions.get(PATCH_B), version: decisions.get(PATCH_B) === "pending" ? 1 : 2,
          findings: [{ severity: "high", category: "evidence", message: "普遍性主张缺少授权证据", evidenceKeys: ["evidence-1"] }],
        },
      ],
    };
  };

  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "研究修订测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "research-revision-ui-token");
  });

  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = procedures.map((procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900001, name: "研究修订测试用户", role: "user" };
      if (procedure === "researchProjects.byId") return { id: 10, title: "生成—评审项目", description: "验证逐项补丁与 proposal 门禁", status: "active", role: "owner", version: 1 };
      if (procedure === "researchSources.list") return { items: [] };
      if (procedure === "researchCorpora.list") return { items: [] };
      if (procedure === "researchImages.list") return { items: [], processing: { enabled: false } };
      if (procedure === "researchCodeArtifacts.list") return { items: [] };
      if (procedure === "researchManuscripts.list") return { items: [{ id: 50, projectId: 10, title: "研究修订测试文稿", status: "active", currentRevisionId: proposalAccepted ? 71 : 70, version: proposalAccepted ? 5 : 4, archivedAt: null, createdAt: NOW, updatedAt: NOW }] };
      if (procedure === "researchManuscripts.byId") return manuscript();
      if (procedure === "researchManuscripts.history") return { items: [{ id: proposalAccepted ? 71 : 70, revisionNo: proposalAccepted ? 2 : 1, contentHash: (proposalAccepted ? "d" : "a").repeat(64), changeSummary: proposalAccepted ? "人工接受生成—评审建议" : "初始版本" }] };
      if (procedure === "researchDrafts.get") return { draft: null, sections: [], currentRevisionId: proposalAccepted ? 71 : 70, stale: false };
      if (procedure === "researchClaims.list") return { items: proposalAccepted ? [] : [{
        id: 400, projectId: 10, manuscriptId: 50, revisionId: 70, sectionId: 80, claimText: "该结论只在当前样本与语境中成立。", status: "supported",
        evidence: [{ id: 500, evidenceKey: "evidence-1", evidenceKind: "metadata", supportType: "supports", sourceTitle: "方法边界研究", locator: "第 3 节", availability: "available" }],
      }] };
      if (procedure === "researchProposals.list") return { items: finalized ? [{ id: 901, projectId: 10, manuscriptId: 50, baseRevisionId: 70, sourceRevisionId: 70, proposalKind: "agent", status: proposalAccepted ? "accepted" : "pending", version: proposalAccepted ? 2 : 1, contentHash: "d".repeat(64), title: "生成—评审修订建议", summary: "一项接受、一项拒绝", stale: false, createdAt: NOW }] : [] };
      if (procedure === "researchProposals.byId") return {
        proposal: { id: 901, projectId: 10, manuscriptId: 50, baseRevisionId: 70, sourceRevisionId: 70, proposalKind: "agent", status: proposalAccepted ? "accepted" : "pending", version: proposalAccepted ? 2 : 1, contentHash: "d".repeat(64), title: "生成—评审修订建议", summary: "一项接受、一项拒绝", createdAt: NOW },
        proposedSections: [], stale: false,
        diff: { summary: { totalSections: 1, changedSections: 1, added: 0, removed: 0, modified: 1, moved: 0, oldChars: 12, newChars: 28, charDelta: 16 }, sections: [{ sectionKey: "introduction", kind: "modified", before: { heading: "引言", level: 1, sortOrder: 0, content: "原始论证需要补充局限。", contentHash: "b".repeat(64) }, after: { heading: "引言", level: 1, sortOrder: 0, content: "修订后的论证更清楚，并保留证据边界。", contentHash: "d".repeat(64) } }] },
      };
      if (procedure === "researchWordArtifacts.listJobs" || procedure === "researchWordArtifacts.listVersions") return { items: [] };
      if (procedure === "researchRevisions.processing") return { enabled: true, confirmationRequired: true, generatorModelAlias: GENERATOR, reviewerModelAlias: REVIEWER };
      if (procedure === "researchRevisions.list") return { items: created ? [job()] : [] };
      if (procedure === "researchRevisions.byId") return { job: job(), patchSet: revoked || options.failAfterCreate ? null : patchSet() };
      if (procedure === "researchRevisions.create") {
        expect(input.projectId).toBe(10);
        expect(input.manuscriptId).toBe(50);
        expect(input.baseRevisionId).toBe(70);
        expect(input.targetSectionId).toBe(80);
        expect(input.evidenceIds).toEqual([500]);
        expect(input.confirmExternalProcessing).toBe(true);
        expect(input.confirmedGeneratorModelAlias).toBe(GENERATOR);
        expect(input.confirmedReviewerModelAlias).toBe(REVIEWER);
        created = true;
        return { job: { ...job(), status: "queued", phase: "generate", version: 1 }, patchSet: null, idempotent: false };
      }
      if (procedure === "researchRevisions.decidePatch") {
        const patchItemId = String(input.patchItemId);
        expect(input.expectedJobVersion).toBe(jobVersion);
        expect(input.expectedPatchSetVersion).toBe(patchSetVersion);
        expect(input.expectedPatchItemVersion).toBe(1);
        if (patchItemId === PATCH_A) expect(input.decision).toBe("accept");
        if (patchItemId === PATCH_B) {
          expect(input.decision).toBe("reject");
          expect(input.reason).toBe("缺少跨场景证据");
        }
        decisions.set(patchItemId, input.decision as "accept" | "reject");
        jobVersion += 1;
        patchSetVersion += 1;
        return { job: job(), patchSet: patchSet(), idempotent: false };
      }
      if (procedure === "researchRevisions.finalize") {
        expect(input.expectedJobVersion).toBe(jobVersion);
        expect(input.expectedPatchSetVersion).toBe(patchSetVersion);
        expect(input.title).toBe("生成—评审修订建议");
        finalized = true;
        jobVersion += 1;
        return { job: job(), outputProposalId: 901, proposalOnly: true, idempotent: false };
      }
      if (procedure === "researchProposals.accept") {
        expect(input.proposalId).toBe(901);
        expect(input.manuscriptVersion).toBe(4);
        proposalAccepted = true;
        return { revision: { id: 71, revisionNo: 2, contentHash: "d".repeat(64) }, proposal: { id: 901, status: "accepted", version: 2 }, idempotent: false };
      }
      return null;
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data.map((item) => ({ result: { data: item } }))) });
  });

  return {
    revoke() {
      revoked = true;
      jobVersion += 1;
    },
  };
}

async function createRevisionJob(page: Page) {
  const panel = page.getByRole("region", { name: "生成—独立评审—逐项修订" });
  await expect(panel).toContainText(`生成器 ${GENERATOR}`);
  await expect(panel).toContainText(`独立评审器 ${REVIEWER}`);
  await panel.getByRole("checkbox", { name: /选择证据：/ }).check();
  await panel.getByLabel("本次修订目标").fill("补充局限并让论证与证据衔接更清楚");
  const createButton = panel.getByRole("button", { name: "创建生成与独立评审任务" });
  await expect(createButton).toBeDisabled();
  await panel.getByRole("checkbox", { name: `确认外发到 ${GENERATOR} 和 ${REVIEWER}` }).check();
  await createButton.click();
  return panel;
}

test("mock UI 精确确认生成/评审模型、逐项决定，并经普通 proposal 人工接受后才升级 revision", async ({ page }) => {
  await installResearchRevisionUiApi(page);
  await page.goto("/research/10");

  const panel = await createRevisionJob(page);

  await expect(panel.getByRole("status")).toContainText("当前正文版本没有改变");
  const detail = panel.getByTestId("research-revision-detail");
  await expect(detail).toContainText("独立评审建议接受局限说明");
  await expect(detail).toContainText("普遍性主张缺少授权证据");
  await expect(page.getByText("当前版本 v1")).toBeVisible();

  const first = detail.getByTestId(`research-revision-patch-${PATCH_A}`);
  await first.getByRole("button", { name: "接受此补丁" }).click();
  await expect(first).toContainText("已接受");

  const second = detail.getByTestId(`research-revision-patch-${PATCH_B}`);
  const reject = second.getByRole("button", { name: "拒绝此补丁" });
  await expect(reject).toBeDisabled();
  await second.getByLabel("拒绝原因（拒绝时必填）").fill("缺少跨场景证据");
  await reject.click();
  await expect(second).toContainText("已拒绝");

  await detail.getByLabel("待审建议标题").fill("生成—评审修订建议");
  await detail.getByRole("button", { name: "汇总已接受补丁并生成待审建议" }).click();
  await expect(panel.getByRole("status")).toContainText("当前正文仍为 v1");

  const proposal = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(proposal).toContainText("生成—评审修订建议");
  await expect(page.getByText("当前版本 v1")).toBeVisible();
  await proposal.getByRole("button", { name: "接受并创建新版本" }).click();
  await expect(page.getByText("建议已接受并生成不可变版本 v2。")) .toBeVisible();
  await expect(page.getByText("当前版本 v2")).toBeVisible();
});

test("mock UI 在授权撤销或证据 head 失效后立即清空缓存的补丁正文", async ({ page }) => {
  const state = await installResearchRevisionUiApi(page);
  await page.goto("/research/10");

  const panel = await createRevisionJob(page);
  const detail = panel.getByTestId("research-revision-detail");
  await expect(detail).toContainText("现有证据仅支持特定语境下的结论");
  await expect(detail).toContainText("原始论证需要补充局限");

  state.revoke();

  await expect(detail).not.toContainText("现有证据仅支持特定语境下的结论", { timeout: 8_000 });
  await expect(detail).not.toContainText("原始论证需要补充局限");
  await expect(panel).toContainText(/输入或授权已失效|正在重新校验任务授权/);
});

test("mock UI 在生成或评审失败后立即显示脱敏终态并保留人工重试门", async ({ page }) => {
  await installResearchRevisionUiApi(page, { failAfterCreate: true });
  await page.goto("/research/10");

  const panel = await createRevisionJob(page);
  const terminal = panel.getByTestId("research-revision-terminal-error");
  await expect(terminal).toBeVisible({ timeout: 8_000 });
  await expect(terminal).toContainText("未生成补丁，也没有修改正文");
  await expect(panel.getByTestId(/^research-revision-patch-/)).toHaveCount(0);
  await expect(panel).not.toContainText(/schema_invalid|provider|api[_ -]?key/i);
  await expect(panel.getByRole("button", { name: "重新确认并重试" })).toBeDisabled();
});
