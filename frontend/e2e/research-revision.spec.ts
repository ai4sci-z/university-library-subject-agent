import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const base = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const apiOrigin = (process.env.E2E_API_ORIGIN
  ?? (/^https?:\/\/(?:127\.0\.0\.1|localhost):5173$/u.test(base) ? "http://127.0.0.1:8787" : base)
).replace(/\/$/, "");
const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";

test.describe.configure({ mode: "serial", retries: 0 });

async function login(page: Page) {
  await loginWithCachedSession(page, { baseURL: base, username, password, role: "user" });
}

async function authToken(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token")
    ?? window.sessionStorage.getItem("library-subject-agent-token") ?? "");
}

async function query<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(`${apiOrigin}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token },
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function mutate(page: Page, token: string, procedure: string, input: unknown) {
  const response = await page.request.post(`${apiOrigin}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }, data: input,
  });
  const body = await response.json() as { error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
}

type ManuscriptAuthorityView = {
  id: number;
  version: number;
  currentRevision: { id: number; parentRevisionId: number | null; revisionNo: number; contentHash: string };
  sections: Array<{ sectionKey: string; content: string; contentHash: string }>;
};

type ProposalAuthorityView = {
  proposal: {
    id: number;
    status: "pending" | "accepted" | "rejected";
    version: number;
    baseRevisionId: number;
    acceptedRevisionId: number | null;
  };
  proposedSections: Array<{ sectionKey: string; content: string; contentHash: string }>;
  stale: boolean;
};

test("真实生成器→独立评审→逐项决定→proposal→人工 revision 闭环", async ({ page }) => {
  test.setTimeout(480_000);
  const stamp = Date.now();
  const marker = `研究修订真实闭环-${stamp}`;
  const manuscriptTitle = `${marker}-文稿`;
  const exactEvidence = `边界证据 ${stamp} 表明，本结论仅适用于当前样本和实验语境，不能直接外推至全部场景。`;

  await login(page);
  const token = await authToken(page);
  let project: { id: number; version: number } | undefined;
  try {
    await page.goto("/research");
    await page.getByLabel("项目名称").fill(marker);
    await page.getByLabel("研究说明（可选）").fill("P1-04 真实生成—独立评审—人工补丁决策验收");
    await page.getByRole("button", { name: "创建项目" }).click();
    await expect(page.getByRole("heading", { name: marker })).toBeVisible();
    const projects = await query<{ items: Array<{ id: number; title: string; version: number }> }>(page, token, "researchProjects.list", { status: "active" });
    project = projects.items.find((item) => item.title === marker);
    expect(project, "新建研究修订项目必须可从权威 API 回读").toBeTruthy();

    const corpus = page.getByRole("region", { name: "长文献语料库" });
    await corpus.getByLabel("新建语料库").fill("研究修订证据集");
    await corpus.getByRole("button", { name: "建立语料库" }).click();
    await expect(corpus.getByRole("status")).toContainText("语料库已建立");
    await corpus.getByLabel("上传文献文件").setInputFiles({
      name: `revision-evidence-${stamp}.md`,
      mimeType: "text/markdown",
      buffer: Buffer.from(`# 适用边界\n\n${exactEvidence}\n\n方法限制必须在正文中明确呈现。`, "utf8"),
    });
    await corpus.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
    await corpus.getByRole("button", { name: "上传并进入摄取队列" }).click();
    await expect(corpus.getByText("已完成", { exact: true })).toBeVisible({ timeout: 35_000 });

    await page.getByLabel("文稿名称").fill(manuscriptTitle);
    await page.getByRole("button", { name: "创建第一份文稿" }).click();
    await expect(page.getByText("当前版本 v1")).toBeVisible();
    await page.getByLabel("正文").fill("本方法在当前实验中表现良好。该结论可以推广到全部应用场景。");
    await expect(page.getByText(/草稿已自动保存到服务器 v/)).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: "预览并保存待审建议" }).click();
    const initial = page.getByRole("dialog", { name: "保存为待审建议" });
    await initial.getByLabel("建议标题/修改说明（可选）").fill("建立研究修订基线");
    await initial.getByRole("button", { name: "保存为待审建议" }).click();
    await page.getByRole("dialog", { name: "审阅持久建议" }).getByRole("button", { name: "接受并创建新版本" }).click();
    await expect(page.getByText("当前版本 v2")).toBeVisible();

    await page.getByLabel("主张内容").fill("当前结果只能支持特定样本与实验语境下的结论。");
    await page.getByRole("button", { name: "保存主张" }).click();
    await page.getByLabel("全文证据检索").fill(String(stamp));
    await page.getByRole("button", { name: "检索全文分片" }).click();
    const evidenceResult = page.locator("article", { hasText: exactEvidence });
    await expect(evidenceResult).toBeVisible();
    await evidenceResult.getByRole("button", { name: "选择该分片" }).click();
    await page.getByLabel("全文证据关系").selectOption("supports");
    await page.getByRole("button", { name: "作为证据关联" }).click();
    await expect(page.getByText("全文分片已作为可追溯证据关联。", { exact: true })).toBeVisible();

    const processing = await query<{ enabled: boolean; generatorModelAlias: string | null; reviewerModelAlias: string | null }>(page, token, "researchRevisions.processing", { projectId: project!.id });
    expect(processing.enabled).toBe(true);
    expect(processing.generatorModelAlias).toBeTruthy();
    expect(processing.reviewerModelAlias).toBeTruthy();

    const panel = page.getByRole("region", { name: "生成—独立评审—逐项修订" });
    await expect(panel).toContainText(`生成器 ${processing.generatorModelAlias}`);
    await expect(panel).toContainText(`独立评审器 ${processing.reviewerModelAlias}`);
    await panel.getByRole("checkbox", { name: /选择证据：/ }).check();
    await panel.getByLabel("本次修订目标").fill("收紧过度外推结论并明确当前样本、实验语境和方法限制；仅做有证据支撑的局部补丁。");
    await panel.getByRole("checkbox", { name: `确认外发到 ${processing.generatorModelAlias} 和 ${processing.reviewerModelAlias}` }).check();
    await panel.getByRole("button", { name: "创建生成与独立评审任务" }).click();
    await expect(panel.getByRole("status")).toContainText("当前正文版本没有改变");
    await expect(page.getByText("当前版本 v2")).toBeVisible();

    const detail = panel.getByTestId("research-revision-detail");
    const terminal = detail.getByTestId(/^research-revision-patch-/).first().or(detail.getByRole("alert"));
    await expect(terminal).toBeVisible({ timeout: 210_000 });
    await expect(detail.getByRole("alert")).toHaveCount(0);
    const patches = detail.getByTestId(/^research-revision-patch-/);
    const patchCount = await patches.count();
    expect(patchCount).toBeGreaterThan(0);
    await expect(detail).toContainText("独立评审");

    const patchSnapshots: Array<{ before: string; replacement: string }> = [];
    for (let index = 0; index < patchCount; index += 1) {
      const patch = patches.nth(index);
      patchSnapshots.push({
        before: (await patch.getByText("原文", { exact: true }).locator("..").locator("p").innerText()).trim(),
        replacement: (await patch.getByText("候选替换", { exact: true }).locator("..").locator("p").innerText()).trim(),
      });
    }
    const acceptedIndex = patchSnapshots.reduce((longest, item, index, items) =>
      item.before.length > items[longest]!.before.length ? index : longest, 0);
    const acceptedPatch = patchSnapshots[acceptedIndex]!;
    expect(acceptedPatch.before).not.toBe(acceptedPatch.replacement);

    for (let index = 0; index < patchCount; index += 1) {
      const patch = patches.nth(index);
      if (index === acceptedIndex) {
        await patch.getByRole("button", { name: "接受此补丁" }).click();
        await expect(patch).toContainText("已接受");
      } else {
        await patch.getByLabel("拒绝原因（拒绝时必填）").fill("真实验收仅接受所选有界补丁，其余保留人工拒绝记录");
        await patch.getByRole("button", { name: "拒绝此补丁" }).click();
        await expect(patch).toContainText("已拒绝");
      }
    }

    const manuscriptList = await query<{ items: Array<{ id: number; title: string }> }>(page, token, "researchManuscripts.list", { projectId: project!.id });
    const authoritativeManuscript = manuscriptList.items.find((item) => item.title === manuscriptTitle);
    expect(authoritativeManuscript, "真实文稿必须能从权威 API 回读").toBeTruthy();
    const manuscriptBeforeFinalize = await query<ManuscriptAuthorityView>(page, token, "researchManuscripts.byId", {
      projectId: project!.id, manuscriptId: authoritativeManuscript!.id,
    });
    const manuscriptId = manuscriptBeforeFinalize.id;
    expect(manuscriptBeforeFinalize.currentRevision.revisionNo).toBe(2);
    const baseRevisionId = manuscriptBeforeFinalize.currentRevision.id;
    const baseSection = manuscriptBeforeFinalize.sections.find((section) => section.content.includes(acceptedPatch.before));
    expect(baseSection, "v2 权威正文必须仍包含被接受补丁的原文片段").toBeTruthy();

    await detail.getByLabel("待审建议标题").fill(`${marker}-生成评审建议`);
    await detail.getByRole("button", { name: "汇总已接受补丁并生成待审建议" }).click();
    await expect(panel.getByRole("status")).toContainText("当前正文仍为 v2");

    const pending = await query<{ items: Array<{ id: number; title: string; status: string }> }>(page, token, "researchProposals.list", {
      projectId: project!.id, manuscriptId, status: "pending", limit: 100,
    });
    const pendingProposal = pending.items.find((item) => item.title === `${marker}-生成评审建议`);
    expect(pendingProposal, "finalize 后必须能从权威 API 回读 pending proposal").toBeTruthy();
    const proposalBeforeAccept = await query<ProposalAuthorityView>(page, token, "researchProposals.byId", {
      projectId: project!.id, manuscriptId, proposalId: pendingProposal!.id,
    });
    expect(proposalBeforeAccept.proposal.status).toBe("pending");
    expect(proposalBeforeAccept.proposal.baseRevisionId).toBe(baseRevisionId);
    expect(proposalBeforeAccept.proposal.acceptedRevisionId).toBeNull();
    expect(proposalBeforeAccept.stale).toBe(false);
    const proposedSection = proposalBeforeAccept.proposedSections.find((section) => section.sectionKey === baseSection!.sectionKey);
    expect(proposedSection?.content).toContain(acceptedPatch.replacement);
    expect(proposedSection?.content).not.toContain(acceptedPatch.before);

    const manuscriptAfterFinalize = await query<ManuscriptAuthorityView>(page, token, "researchManuscripts.byId", {
      projectId: project!.id, manuscriptId,
    });
    expect(manuscriptAfterFinalize.currentRevision.id).toBe(baseRevisionId);
    expect(manuscriptAfterFinalize.currentRevision.revisionNo).toBe(2);
    expect(manuscriptAfterFinalize.version).toBe(manuscriptBeforeFinalize.version);

    const proposal = page.getByRole("dialog", { name: "审阅持久建议" });
    await expect(proposal).toContainText(`${marker}-生成评审建议`);
    await expect(page.getByText("当前版本 v2")).toBeVisible();
    await proposal.getByRole("button", { name: "接受并创建新版本" }).click();
    await expect(page.getByText("建议已接受并生成不可变版本 v3。")) .toBeVisible();
    await expect(page.getByText("当前版本 v3")).toBeVisible();

    const manuscriptAfterAccept = await query<ManuscriptAuthorityView>(page, token, "researchManuscripts.byId", {
      projectId: project!.id, manuscriptId,
    });
    expect(manuscriptAfterAccept.currentRevision.revisionNo).toBe(3);
    expect(manuscriptAfterAccept.currentRevision.parentRevisionId).toBe(baseRevisionId);
    expect(manuscriptAfterAccept.currentRevision.id).not.toBe(baseRevisionId);
    expect(manuscriptAfterAccept.version).toBe(manuscriptBeforeFinalize.version + 1);
    const acceptedSection = manuscriptAfterAccept.sections.find((section) => section.sectionKey === baseSection!.sectionKey);
    expect(acceptedSection?.content).toContain(acceptedPatch.replacement);
    expect(acceptedSection?.content).not.toContain(acceptedPatch.before);
    const proposalAfterAccept = await query<ProposalAuthorityView>(page, token, "researchProposals.byId", {
      projectId: project!.id, manuscriptId, proposalId: pendingProposal!.id,
    });
    expect(proposalAfterAccept.proposal.status).toBe("accepted");
    expect(proposalAfterAccept.proposal.acceptedRevisionId).toBe(manuscriptAfterAccept.currentRevision.id);

    await page.reload();
    await expect(page.getByRole("heading", { name: marker })).toBeVisible();
    await expect(page.getByText("当前版本 v3")).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(`${marker}-生成评审建议`) })).toContainText("已接受");
    const manuscriptAfterReload = await query<ManuscriptAuthorityView>(page, token, "researchManuscripts.byId", {
      projectId: project!.id, manuscriptId,
    });
    expect(manuscriptAfterReload.currentRevision.id).toBe(manuscriptAfterAccept.currentRevision.id);
    expect(manuscriptAfterReload.currentRevision.revisionNo).toBe(3);
    expect(manuscriptAfterReload.sections.find((section) => section.sectionKey === baseSection!.sectionKey)?.content)
      .toBe(acceptedSection!.content);
  } finally {
    if (project) {
      const activeProject = await query<{ id: number; version: number; status: "active" | "archived" }>(page, token, "researchProjects.byId", { projectId: project.id });
      if (activeProject.status === "active") {
        await mutate(page, token, "researchProjects.archive", { projectId: activeProject.id, version: activeProject.version });
      }
    }
  }
});
