import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const base = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const apiOrigin = (process.env.E2E_API_ORIGIN
  ?? (/^https?:\/\/(?:127\.0\.0\.1|localhost):5173$/u.test(base) ? "http://127.0.0.1:8787" : base)
).replace(/\/$/, "");
const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const realDoi = process.env.PUBLIC_REAL_DOI ?? "10.1038/s41586-020-2649-2";
const expectedPlannerSource = process.env.E2E_EXPECT_MODEL_PLANNER === "false" ? "确定性 Planner" : "模型 JSON Planner";
// 一个模型计划动作最多覆盖 2 × 25s 上游边界；共享模型队列、退避、传输和界面
// 提交使用独立余量。仍只等明确版本或 role=alert，不使用 sleep 或 Playwright 重试。
const plannerResultTimeoutMs = 100_000;

async function login(page: Page) {
  await loginWithCachedSession(page, { baseURL: base, username, password, role: "user" });
}

async function authToken(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token")
    ?? window.sessionStorage.getItem("library-subject-agent-token") ?? "");
}

async function query<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(`${apiOrigin}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function mutate(page: Page, token: string, procedure: string, input: unknown) {
  const response = await page.request.post(`${apiOrigin}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }, data: input
  });
  const body = await response.json() as { error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
}

async function expectPlanVersion(page: Page, version: number) {
  const approval = page.getByLabel("研究计划审批");
  const success = approval.getByText(`研究计划 v${version}`, { exact: true });
  const failure = page.getByRole("alert");
  await expect(success.or(failure).first()).toBeVisible({ timeout: plannerResultTimeoutMs });
  await expect(failure).toHaveCount(0);
  await expect(success).toBeVisible();
}

test("真实论文项目：创建、Crossref DOI 快照、重复导入幂等、归档与恢复", async ({ page }) => {
  // 本流程含 Crossref、两次模型 Planner、自动保存和完整 Agent 人工门；
  // 总上限独立于每个动作的明确状态等待，超出仍会失败并保留 trace/截图。
  test.setTimeout(300_000);
  const marker = `真实文献验收-${Date.now()}`;
  await login(page);
  const token = await authToken(page);
  let project: { id: number; version: number } | undefined;
  try {
  await page.goto("/profile");
  await page.getByRole("link", { name: "论文项目" }).click();
  await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();

  await page.getByLabel("项目名称").fill(marker);
  await page.getByLabel("研究说明（可选）").fill("生产真实来源与不可变快照验收");
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();
  const projects = await query<{ items: Array<{ id: number; title: string; version: number }> }>(page, token, "researchProjects.list", { status: "active" });
  project = projects.items.find((item) => item.title === marker);
  expect(project, "新建项目必须能从权威 API 回读").toBeTruthy();

  await page.getByLabel("DOI").fill(realDoi);
  await page.getByRole("button", { name: "导入并建立快照" }).click();
  await expect(page.getByRole("button", { name: "正在获取并校验…" })).toBeDisabled();
  await expect(page.getByRole("status")).toContainText("已保存", { timeout: 35_000 });
  const sourceCards = page.locator("article", { hasText: "Crossref" });
  await expect(sourceCards).toHaveCount(1);
  await expect(sourceCards.first()).toContainText(realDoi.toLowerCase());
  await expect(sourceCards.first().getByRole("link", { name: "查看来源页面" })).toHaveAttribute("href", /^https:\/\//);

  await page.getByLabel("DOI").fill(`https://doi.org/${realDoi}`);
  await page.getByRole("button", { name: "导入并建立快照" }).click();
  await expect(page.getByRole("status")).toContainText("复用已有快照");
  await expect(sourceCards).toHaveCount(1);

  await expect(page.getByRole("heading", { name: "论文文稿与版本" })).toBeVisible();
  await page.getByLabel("文稿名称").fill(`${marker}-文稿`);
  await page.getByRole("button", { name: "创建第一份文稿" }).click();
  await expect(page.getByText("当前版本 v1")).toBeVisible();
  await page.getByLabel("正文").fill("这是经用户确认后才能形成版本的引言。");
  await expect(page.getByText("草稿已自动保存到服务器 v1", { exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "添加章节" }).click();
  await expect(page.getByLabel("章节标题")).toHaveCount(2);
  await page.getByLabel("章节标题").nth(1).fill("方法");
  await page.getByLabel("正文").nth(1).fill("方法章节与引言一起冻结为完整 revision。");
  await expect(page.getByText("草稿已自动保存到服务器 v1", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("自动保存状态")).toContainText(/最新编辑尚未保存|正在自动保存/);
  await expect(page.getByText("草稿已自动保存到服务器 v2", { exact: true })).toBeVisible({ timeout: 10_000 });
  await page.reload();
  await expect(page.getByText("已恢复上次自动保存的服务器草稿。确认前，当前不可变版本不会改变。")).toBeVisible();
  await expect(page.getByLabel("章节标题")).toHaveCount(2);
  await expect(page.getByLabel("正文").first()).toHaveValue("这是经用户确认后才能形成版本的引言。");
  await expect(page.getByLabel("正文").nth(1)).toHaveValue("方法章节与引言一起冻结为完整 revision。");
  await page.getByRole("button", { name: "预览并保存待审建议" }).click();
  const revisionDialog = page.getByRole("dialog", { name: "保存为待审建议" });
  await expect(revisionDialog).toContainText("当前 v1 保持不变");
  await expect(revisionDialog).toContainText("这是经用户确认后才能形成版本的引言。");
  await revisionDialog.getByLabel("建议标题/修改说明（可选）").fill("新增方法章节");
  await revisionDialog.getByRole("button", { name: "保存为待审建议" }).click();
  await expect(page.getByText(/待审建议已持久保存/)).toBeVisible();
  await expect(page.getByText("当前版本 v1")).toBeVisible();

  await page.reload();
  await expect(page.getByText("当前版本 v1")).toBeVisible();
  const savedProposal = page.getByRole("button", { name: /新增方法章节/ });
  await expect(savedProposal).toContainText("待审");
  await savedProposal.click();
  const reviewDialog = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(reviewDialog).toContainText("固定基线");
  await expect(reviewDialog).toContainText("方法章节与引言一起冻结为完整 revision。");
  await reviewDialog.getByRole("button", { name: "接受并创建新版本" }).click();
  await expect(page.getByText("建议已接受并生成不可变版本 v2。")).toBeVisible();
  await expect(page.getByText("当前版本 v2")).toBeVisible();

  await page.getByLabel("正文").first().fill("这是一条只用于验证明确放弃的临时草稿。");
  await expect(page.getByText(/草稿已自动保存到服务器 v/)).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "放弃未提交草稿" }).click();
  const discardDialog = page.getByRole("dialog", { name: "放弃未提交草稿？" });
  await discardDialog.getByRole("button", { name: "确认放弃并恢复" }).click();
  await expect(page.getByText("自动草稿已放弃，编辑区已恢复为当前确认版本。")).toBeVisible();
  await expect(page.getByLabel("正文").first()).toHaveValue("这是经用户确认后才能形成版本的引言。");

  await page.getByLabel("正文").first().fill("这是一条会被拒绝的正文改动。");
  await page.getByRole("button", { name: "预览并保存待审建议" }).click();
  await page.getByRole("dialog", { name: "保存为待审建议" }).getByLabel("建议标题/修改说明（可选）").fill("拒绝候选");
  await page.getByRole("dialog", { name: "保存为待审建议" }).getByRole("button", { name: "保存为待审建议" }).click();
  const rejectDialog = page.getByRole("dialog", { name: "审阅持久建议" });
  await rejectDialog.getByLabel("审阅说明（拒绝时必填）").fill("缺少证据，暂不进入正文");
  await rejectDialog.getByRole("button", { name: "拒绝并保留记录" }).click();
  await expect(page.getByText(/建议已拒绝/)).toBeVisible();
  await expect(page.getByText("当前版本 v2")).toBeVisible();

  await page.getByRole("button", { name: "恢复为待审建议" }).click();
  const restoreDialog = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(restoreDialog).toContainText("恢复到 v1");
  await restoreDialog.getByRole("button", { name: "接受并创建新版本" }).click();
  await expect(page.getByText("建议已接受并生成不可变版本 v3。")).toBeVisible();
  await expect(page.getByText("当前版本 v3")).toBeVisible();

  await page.getByLabel("所属章节").selectOption({ label: "引言" });
  await page.getByLabel("主张内容").fill("该论文的书目元数据可以被稳定追溯。");
  await page.getByRole("button", { name: "保存主张" }).click();
  await expect(page.getByText("缺少支持证据")).toBeVisible();
  await page.getByLabel("关系").selectOption("supports");
  await page.getByLabel("证据定位").fill("Crossref:title");
  await page.getByRole("button", { name: "关联元数据快照" }).click();
  await expect(page.getByText("元数据证据")).toBeVisible();
  await expect(page.getByText("已支持")).toBeVisible();

  await page.getByRole("button", { name: "归档项目" }).click();
  await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
  await page.getByLabel("显示已归档项目").check();
  const projectCard = page.locator("article", { hasText: marker });
  await expect(projectCard).toContainText("已归档");
  await projectCard.getByRole("link", { name: "进入项目" }).click();
  await expect(page.getByRole("button", { name: "恢复项目" })).toBeVisible();
  await expect(page.getByRole("button", { name: "项目已归档" })).toBeDisabled();
  await page.getByRole("button", { name: "恢复项目" }).click();
  await expect(page.getByRole("button", { name: "归档项目" })).toBeVisible();

  await page.goto("/agent");
  await expect(page.getByRole("heading", { name: "智能任务工作台" })).toBeVisible();
  await page.getByLabel("论文项目").selectOption({ label: marker });
  await expect(page.getByLabel("文稿").locator("option", { hasText: `${marker}-文稿` })).toHaveCount(1);
  await page.getByLabel("文稿").selectOption({ label: `${marker}-文稿` });
  await expect(page.getByText(/将固定输入 revision/)).toBeVisible();
  await page.getByLabel("任务目标").fill("为引言补写一句研究目的");
  await page.getByRole("button", { name: "生成可审阅计划" }).click();
  await expectPlanVersion(page, 1);
  await expect(page.getByLabel("研究计划审批")).toContainText(`计划来源：${expectedPlannerSource}`);
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v1");
  await expect(page.getByLabel("研究计划审批")).toContainText("sha256:");
  await page.getByLabel("任务目标").fill("为引言补写一句有来源、可复核的研究目的");
  await page.getByLabel("修订说明").fill("补充来源与复核要求");
  await page.getByRole("button", { name: "生成新计划版本" }).click();
  await expectPlanVersion(page, 2);
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v2");
  await page.getByRole("button", { name: "批准并锁定 v2" }).click();
  await expect(page.getByLabel("研究计划审批")).toContainText("已批准");
  await page.reload();
  await expect(page.getByLabel("研究计划审批")).toContainText("研究计划 v2");
  await expect(page.getByLabel("研究计划审批")).toContainText("已批准");
  await page.getByRole("button", { name: "按 v2 启动" }).click();
  const currentTask = page.getByLabel("当前任务");
  await expect(currentTask.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(currentTask.getByLabel("节点人工确认")).toContainText("执行前人工确认");
  await expect(currentTask.getByLabel("节点人工确认")).toContainText("审批指纹");
  await expect(currentTask.getByLabel("节点人工确认")).toContainText("本研究旨在");
  await page.reload();
  await expect(currentTask.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(currentTask.getByRole("button", { name: "批准并继续复核" })).toBeVisible();
  await currentTask.getByRole("button", { name: "批准并继续复核" }).click();
  await expect(currentTask.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 15_000 });
  const nodeExecution = currentTask.getByLabel("计划节点执行");
  await expect(nodeExecution).toContainText("检索与冻结证据");
  await expect(nodeExecution).toContainText("证据分析与结构设计");
  await expect(nodeExecution).toContainText("研究文本起草");
  await expect(nodeExecution).toContainText("一致性与幻觉复核");
  await expect(nodeExecution.getByText("已完成", { exact: true })).toHaveCount(4);
  await expect(currentTask.getByText(/固定输入：项目/)).toBeVisible();
  await expect(currentTask.getByText(/crossref/i)).toBeVisible();
  await page.getByRole("button", { name: "保存为待审文稿建议" }).click();
  await expect(page.getByText(/已保存为待审建议/)).toBeVisible();
  await page.getByRole("link", { name: "现在审阅" }).click();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();
  await expect(page.getByText("当前版本 v3")).toBeVisible();
  await page.getByRole("button", { name: /Agent 任务/ }).click();
  const agentReview = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(agentReview).toContainText("Agent 任务");
  await agentReview.getByRole("button", { name: "接受并创建新版本" }).click();
  await expect(page.getByText("当前版本 v4")).toBeVisible();
  } finally {
    if (project) {
      const latest = await query<{ items: Array<{ id: number; version: number }> }>(page, token, "researchProjects.list", { status: "active" });
      const activeProject = latest.items.find((item) => item.id === project!.id);
      if (activeProject) await mutate(page, token, "researchProjects.archive", { projectId: activeProject.id, version: activeProject.version });
    }
  }
});
