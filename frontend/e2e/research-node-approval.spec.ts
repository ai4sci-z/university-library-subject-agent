import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const base = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const apiOrigin = (process.env.E2E_API_ORIGIN
  ?? (/^https?:\/\/(?:127\.0\.0\.1|localhost):5173$/u.test(base) ? "http://127.0.0.1:8787" : base)
).replace(/\/$/, "");
const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const expectedPlannerSource = process.env.E2E_EXPECT_MODEL_PLANNER === "false" ? "确定性 Planner" : "模型 JSON Planner";
// 生产 Planner 单次上游边界 25s、最多 2 次；共享模型队列、退避、网络传输和
// React 提交使用独立余量。仍只等待明确成功或 role=alert，不用 sleep/重试掩盖失败。
const plannerResultTimeoutMs = 100_000;

async function expectPlanVersion(page: Parameters<typeof loginWithCachedSession>[0], version: number) {
  const approval = page.getByLabel("研究计划审批");
  const success = approval.getByText(`研究计划 v${version}`, { exact: true });
  const failure = page.getByRole("alert");
  await expect(success.or(failure).first()).toBeVisible({ timeout: plannerResultTimeoutMs });
  await expect(failure).toHaveCount(0);
  await expect(success).toBeVisible();
}

async function authToken(page: Parameters<typeof loginWithCachedSession>[0]) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token")
    ?? window.sessionStorage.getItem("library-subject-agent-token") ?? "");
}

async function query<T>(page: Parameters<typeof loginWithCachedSession>[0], token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(`${apiOrigin}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function mutate(page: Parameters<typeof loginWithCachedSession>[0], token: string, procedure: string, input: unknown) {
  const response = await page.request.post(`${apiOrigin}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }, data: input
  });
  const body = await response.json() as { error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
}

test("真实科研节点拒绝后持久取消且不产生最终结果", async ({ page }) => {
  test.setTimeout(190_000);
  const marker = `人工门拒绝验收-${Date.now()}`;
  await loginWithCachedSession(page, { baseURL: base, username, password, role: "user" });
  const token = await authToken(page);
  let project: { id: number; version: number } | undefined;
  try {
    await page.goto(`${base}/research`);
    await page.getByLabel("项目名称").fill(marker);
    await page.getByRole("button", { name: "创建项目" }).click();
    await expect(page.getByRole("heading", { name: marker })).toBeVisible();
    const projects = await query<{ items: Array<{ id: number; title: string; version: number }> }>(page, token, "researchProjects.list", { status: "active" });
    project = projects.items.find((item) => item.title === marker);
    expect(project, "新建项目必须能从权威 API 回读").toBeTruthy();
    await page.getByLabel("文稿名称").fill(`${marker}-文稿`);
    await page.getByRole("button", { name: "创建第一份文稿" }).click();
    await expect(page.getByText("当前版本 v1")).toBeVisible();

    await page.goto(`${base}/agent`);
    await page.getByLabel("论文项目").selectOption({ label: marker });
    await page.getByLabel("文稿").selectOption({ label: `${marker}-文稿` });
    await expect(page.getByText(/将固定输入 revision/)).toBeVisible();
    await page.getByLabel("任务目标").fill("生成一段必须经过人工确认的研究目的文本");
    const createPlan = page.getByRole("button", { name: "生成可审阅计划" });
    await expect(createPlan).toBeEnabled();
    await createPlan.click();
    await expectPlanVersion(page, 1);
    await expect(page.getByLabel("研究计划审批")).toContainText(`计划来源：${expectedPlannerSource}`);
    await page.getByRole("button", { name: "批准并锁定 v1" }).click();
    await page.getByRole("button", { name: "按 v1 启动" }).click();

    const currentTask = page.getByLabel("当前任务");
    await expect(currentTask.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 15_000 });
    const gate = currentTask.getByLabel("节点人工确认");
    await gate.getByLabel("拒绝理由（拒绝时必填）").fill("证据不足，本轮不进入最终复核");
    await gate.getByRole("button", { name: "拒绝并终止任务" }).click();
    await page.getByRole("alertdialog", { name: "拒绝节点并终止本轮任务" })
      .getByRole("button", { name: "确认拒绝并终止" }).click();
    await expect(currentTask.getByRole("heading", { name: "已取消", exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(currentTask.getByLabel("任务结果")).toHaveCount(0);
    await expect(currentTask).toContainText("user_rejected");

    await page.reload();
    await expect(currentTask.getByRole("heading", { name: "已取消", exact: true })).toBeVisible();
    await expect(currentTask.getByLabel("任务结果")).toHaveCount(0);
    await expect(currentTask.getByRole("button", { name: "批准并继续复核" })).toHaveCount(0);
  } finally {
    if (project) await mutate(page, token, "researchProjects.archive", { projectId: project.id, version: project.version });
  }
});
