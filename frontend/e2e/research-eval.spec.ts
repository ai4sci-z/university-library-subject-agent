import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL } from "../../backend/src/lib/research-eval-seed-dataset";
import { requireLocalMutatingTarget } from "./helpers/mutating-target";

const BASE = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const API_BASE = (process.env.E2E_API_BASE_URL ?? BASE).replace(/\/$/, "");
requireLocalMutatingTarget(BASE, "科研评测 canary / seed 真实链路 E2E");
requireLocalMutatingTarget(API_BASE, "科研评测 canary / seed 真实链路 API");

async function authToken(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("library-subject-agent-token") ?? "");
}

async function mutate<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.post(`${API_BASE}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token },
    data: input
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function query<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(
    `${API_BASE}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token } }
  );
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function registerOwner(page: Page, suffix: string) {
  const username = `eval${suffix}`;
  const password = "EvalPass888";
  await page.goto("/register");
  await page.getByPlaceholder("您的真实姓名").fill(`评测验收${suffix}`);
  await page.getByPlaceholder("用于登录的用户名").fill(username);
  await page.getByPlaceholder("用于登录和通知").fill(`${username}@test.cn`);
  await page.getByPlaceholder("至少8位字符").fill(password);
  await page.getByPlaceholder("再次输入密码").fill(password);
  await page.locator(".auth-agreement input").check();
  const registrationResponse = page.waitForResponse((response) =>
    response.url().includes("/trpc/localAuth.register") && response.request().method() === "POST"
  );
  await page.getByRole("button", { name: "注册并验证邮箱" }).click();
  const response = await registrationResponse;
  const payload = await response.json() as { error?: { message?: string; json?: { message?: string } } };
  expect(response.ok(), `localAuth.register: ${payload.error?.json?.message ?? payload.error?.message ?? response.statusText()}`).toBeTruthy();
  await expect(page).toHaveURL(/\/verify-email/);
  await page.getByRole("link", { name: "打开开发环境验证链接" }).click();
  await page.getByRole("button", { name: "验证邮箱" }).click();
  await expect(page.getByText("邮箱验证成功")).toBeVisible();

  await page.getByRole("link", { name: "返回登录" }).click();
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill(password);
  await page.getByLabel("保持登录").check();
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/);
}

test("正式评测 canary：真实创建、刷新持久、四项服务端报告与精确归档", async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = `${Date.now()}`.slice(-10);
  const marker = `正式评测零外发验收-${suffix}`;
  let projectId: number | null = null;

  await registerOwner(page, suffix);
  const token = await authToken(page);

  try {
    await page.goto("/research");
    await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();

    await page.getByLabel("项目名称").fill(marker);
    await page.getByLabel("研究说明（可选）").fill("确定性基础设施 canary；禁止任何候选模型或评审模型外发");
    await page.getByRole("button", { name: "创建项目" }).click();
    await expect(page.getByRole("heading", { name: marker })).toBeVisible();
    const match = new URL(page.url()).pathname.match(/^\/research\/(\d+)$/);
    expect(match, "创建后必须进入唯一项目工作区").not.toBeNull();
    projectId = Number(match![1]);

    const panel = page.getByRole("region", { name: "科研评测运行与报告" });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("不向外部模型发送内容");
    await expect(panel.getByRole("note")).toContainText("不评价模型或科研答案质量");
    await expect(panel.getByRole("note")).toContainText("不得用本报告核销模型质量");
    await expect(panel).toContainText("CANARY · 基础设施金丝雀");
    await expect(panel).toContainText("4 / 零外发");

    await panel.getByRole("button", { name: "运行基础设施评测" }).click();
    await expect(panel.getByRole("status")).toContainText("新的不可变基础设施评测运行");
    await expect(panel.getByLabel("科研评测运行列表").locator("button")).toHaveCount(1);

    // 监听器必须先于刷新注册，避免本地 worker 很快完成后遗漏真实报告响应。
    const reportResponse = page.waitForResponse((response) =>
      response.url().includes("/trpc/researchEvals.report") && response.request().method() === "GET" && response.ok(),
    );
    // 浏览器整页刷新必须从真实后端恢复同一条运行，而不是依赖 React 内存状态。
    await page.reload();
    const restoredPanel = page.getByRole("region", { name: "科研评测运行与报告" });
    await expect(restoredPanel.getByLabel("科研评测运行列表").locator("button")).toHaveCount(1);

    await expect(restoredPanel.getByLabel("科研评测运行详情")).toContainText("已通过", { timeout: 30_000 });
    const response = await reportResponse;
    const wire = await response.json() as Array<{
      result?: { data?: {
        json?: { cases?: Array<{ metrics?: Array<{ passed?: boolean }>; status?: string; trace?: { verified?: boolean; scope?: string } }> };
        cases?: Array<{ metrics?: Array<{ passed?: boolean }>; status?: string; trace?: { verified?: boolean; scope?: string } }>;
      } };
    }> | {
      result?: { data?: {
        json?: { cases?: Array<{ metrics?: Array<{ passed?: boolean }>; status?: string; trace?: { verified?: boolean; scope?: string } }> };
        cases?: Array<{ metrics?: Array<{ passed?: boolean }>; status?: string; trace?: { verified?: boolean; scope?: string } }>;
      } };
    };
    const body = Array.isArray(wire) ? wire[0] : wire;
    const cases = body.result?.data?.json?.cases ?? body.result?.data?.cases ?? [];
    expect(cases, "服务端报告必须精确返回固定四项 canary 用例").toHaveLength(4);
    expect(cases.every((item) => item.status === "passed"
      && Boolean(item.metrics?.length) && item.metrics!.every((metric) => metric.passed === true)
      && item.trace?.verified === true && item.trace.scope === "infrastructure"),
      "四项用例必须均由服务端验证通过").toBe(true);

    const details = restoredPanel.getByLabel("科研评测运行详情");
    const runFacts = details.locator("dl").first();
    await expect(runFacts.getByText("模型调用", { exact: true }).locator("..")).toContainText(/^模型调用\s*0$/);
    await expect(runFacts.getByText("Token / 费用", { exact: true }).locator("..")).toContainText(/^Token \/ 费用\s*0 \/ 0 μ$/);
    const report = restoredPanel.getByLabel("科研评测服务端报告");
    await expect(report).toBeVisible();
    await expect(report.getByText("服务端验证通过", { exact: true })).toHaveCount(4);
    await expect(report.getByLabel("评测安全账本摘要")).toContainText("候选 0 · 评审 0");
    await expect(report.getByLabel("评测安全账本摘要")).toContainText("4 / 4 案按声明范围核验");
    await expect(report).toContainText("sha256:");

    // 成功路径同样验证前端归档入口；finally 负责所有提前失败路径的精确兜底清理。
    await page.getByRole("button", { name: "归档项目" }).click();
    await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
    await page.getByLabel("显示已归档项目").check();
    const archived = page.locator("article", { hasText: marker });
    await expect(archived).toHaveCount(1);
    await expect(archived).toContainText("已归档");
  } finally {
    if (projectId !== null) {
      const active = await query<{ items: Array<{ id: number; version: number }> }>(page, token, "researchProjects.list", { status: "active" });
      const project = active.items.find((item) => item.id === projectId);
      if (project) await mutate(page, token, "researchProjects.archive", { projectId, version: project.version });
    }
  }
});

test("正式评测 Judge canary：零外发双顺序账本、安全摘要与精确归档", async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = `${Date.now()}`.slice(-10);
  const marker = `Judge合成账本金丝雀-${suffix}`;
  let projectId: number | null = null;

  await registerOwner(page, `j${suffix.slice(1)}`);
  const token = await authToken(page);

  try {
    await page.goto("/research");
    await page.getByLabel("项目名称").fill(marker);
    await page.getByLabel("研究说明（可选）").fill("确定性合成账本 A/B 与 B/A 双顺序 canary；禁止外部模型和真实 Judge");
    await page.getByRole("button", { name: "创建项目" }).click();
    await expect(page.getByRole("heading", { name: marker })).toBeVisible();
    const match = new URL(page.url()).pathname.match(/^\/research\/(\d+)$/);
    expect(match, "创建后必须进入唯一项目工作区").not.toBeNull();
    projectId = Number(match![1]);

    const processing = await query<{
      datasetOptions: Array<{ kind: "canary" | "seed" | "judge_canary"; available: boolean }>;
    }>(page, token, "researchEvals.processing", { projectId });
    expect(processing.datasetOptions.find((item) => item.kind === "judge_canary")?.available,
      "Judge 合成账本 canary 必须由服务端明确开放").toBe(true);

    const panel = page.getByRole("region", { name: "科研评测运行与报告" });
    await panel.getByLabel("评测数据集").selectOption("judge_canary");
    await expect(panel).toContainText("CANARY · 合成账本 canary");
    await expect(panel.getByRole("note")).toContainText("外部模型 0");
    await expect(panel.getByRole("note")).toContainText("真实 Judge 0");
    await expect(panel.getByRole("note")).toContainText("不核销金标或质量");
    await panel.getByRole("button", { name: "运行合成账本 canary" }).click();
    await expect(panel.getByLabel("科研评测运行详情")).toContainText("已通过", { timeout: 30_000 });

    await page.reload();
    const restored = page.getByRole("region", { name: "科研评测运行与报告" });
    const report = restored.getByRole("region", { name: "科研评测服务端报告" });
    await expect(report).toBeVisible({ timeout: 15_000 });
    const summary = report.getByLabel("评测安全账本摘要");
    await expect(report).toContainText("合成账本 canary 事实");
    await expect(summary).toContainText("candidate 1 · judgeReceipts 2");
    await expect(summary).toContainText("外部模型 0 · 真实 Judge 0");
    await expect(summary).toContainText("0 / 0 μ");
    await expect(report).toContainText("不核销金标或质量");
    await expect(report).not.toContainText("sha256:");

    const listed = await query<{ items: Array<{ publicId: string; datasetKind?: string }> }>(
      page, token, "researchEvals.list", { projectId, limit: 50 }
    );
    const judgeRun = listed.items.find((item) => item.datasetKind === "judge_canary");
    expect(judgeRun, "真实运行列表必须保留 judge_canary 身份").toBeDefined();
    const wire = await query<{
      summary: {
        ledgerEntries: { candidate: number; judgeReceipts: number };
        judgePair: { status: "agreed" | "conflict" | "error" | "stale"; outcome: "candidate_a" | "candidate_b" | "tie" | "uncertain" | null };
        externalModelCalls: number;
        realJudgeCalls: number;
      } | null;
    }>(page, token, "researchEvals.report", { projectId, runPublicId: judgeRun!.publicId });
    expect(wire.summary).not.toBeNull();
    expect(wire.summary?.ledgerEntries).toEqual({ candidate: 1, judgeReceipts: 2 });
    expect(wire.summary?.externalModelCalls).toBe(0);
    expect(wire.summary?.realJudgeCalls).toBe(0);
    expect(wire.summary?.judgePair.status).toBe("agreed");

    await page.getByRole("button", { name: "归档项目" }).click();
    await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
  } finally {
    if (projectId !== null) {
      const active = await query<{ items: Array<{ id: number; version: number }> }>(page, token, "researchProjects.list", { status: "active" });
      const project = active.items.find((item) => item.id === projectId);
      if (project) await mutate(page, token, "researchProjects.archive", { projectId, version: project.version });
    }
  }
});

test("正式评测 seed：真实产品 Agent 完成后单题回放、刷新持久且零模型外呼", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = `${Date.now()}`.slice(-10);
  const marker = `seed真实回放验收-${suffix}`;
  let projectId: number | null = null;

  await registerOwner(page, `s${suffix.slice(1)}`);
  const token = await authToken(page);

  try {
    await page.goto("/research");
    await page.getByLabel("项目名称").fill(marker);
    await page.getByLabel("研究说明（可选）").fill("只回放同项目真实科研 Agent trace；禁止新增模型外呼");
    await page.getByRole("button", { name: "创建项目" }).click();
    await expect(page.getByRole("heading", { name: marker })).toBeVisible();
    const match = new URL(page.url()).pathname.match(/^\/research\/(\d+)$/);
    expect(match, "创建后必须进入唯一项目工作区").not.toBeNull();
    projectId = Number(match![1]);

    const processing = await query<{
      datasetOptions: Array<{
        kind: "canary" | "seed";
        available: boolean;
      }>;
    }>(page, token, "researchEvals.processing", { projectId });
    const seedOption = processing.datasetOptions.find((item) => item.kind === "seed");
    expect(seedOption?.available, "seed 数据集必须由服务端明确开放").toBe(true);

    const manuscript = await mutate<{ id: number; version: number; revisionId: number }>(page, token,
      "researchManuscripts.create", { projectId, title: `${marker}-文稿`, firstHeading: "研究背景" });
    const draft = await mutate<{
      plan: { id: string; currentVersion: { id: string; contentHash: string } };
    }>(page, token, "researchPlans.create", {
      projectId,
      manuscriptId: manuscript.id,
      manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.revisionId,
      requestKey: randomUUID(),
      title: `${marker}-冻结计划`,
      objective: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
      constraints: [],
      sourceRequirements: []
    });
    const approved = await mutate<typeof draft>(page, token, "researchPlans.decide", {
      projectId,
      planId: draft.plan.id,
      planVersionId: draft.plan.currentVersion.id,
      contentHash: draft.plan.currentVersion.contentHash,
      decision: "approve",
      decisionKey: randomUUID(),
      reason: "seed S1 本机真实链路验收"
    });
    const started = await mutate<{ run: { id: string } }>(page, token, "researchPlans.startRun", {
      projectId,
      planId: approved.plan.id,
      planVersionId: approved.plan.currentVersion.id,
      contentHash: approved.plan.currentVersion.contentHash,
      requestKey: randomUUID(),
      sessionId: `eval-seed-${suffix}`,
      sourceSnapshotIds: []
    });

    await expect.poll(async () => {
      const status = await query<{ run: {
        status: string;
        version: number;
        planNodes: Array<{
          id: string;
          status: string;
          version: number;
          approvalContext: { approvalHash: string } | null;
        }>;
      } }>(page, token, "agentRuns.status", { id: started.run.id });
      if (status.run.status === "waiting_for_user") {
        const waiting = status.run.planNodes.find((node) => node.status === "waiting_for_user" && node.approvalContext?.approvalHash);
        if (waiting?.approvalContext) {
          await mutate(page, token, "agentRuns.decideNode", {
            id: started.run.id,
            nodeId: waiting.id,
            decision: "approve",
            requestKey: randomUUID(),
            expectedRunVersion: status.run.version,
            expectedNodeVersion: waiting.version,
            approvalHash: waiting.approvalContext.approvalHash
          });
        }
      }
      return status.run.status;
    }, { timeout: 60_000 }).toBe("completed");

    const eligible = await query<{ items: Array<{ publicId: string }> }>(
      page, token, "researchEvals.eligibleSeedRuns", { projectId, limit: 50 }
    );
    expect(eligible.items.map((item) => item.publicId)).toContain(started.run.id);

    await page.goto(`/research/${projectId}`);
    const panel = page.getByRole("region", { name: "科研评测运行与报告" });
    await panel.getByLabel("评测数据集").selectOption("seed");
    await expect(panel.getByLabel("可评测科研 Agent 运行").locator(`option[value="${started.run.id}"]`)).toHaveCount(1);
    await panel.getByLabel("可评测科研 Agent 运行").selectOption(started.run.id);
    await panel.getByRole("button", { name: "运行范围约束保持·产品运行回放（独立S1）" }).click();
    await expect(panel.getByLabel("科研评测运行详情")).toContainText("已通过", { timeout: 45_000 });

    await page.reload();
    const restored = page.getByRole("region", { name: "科研评测运行与报告" });
    const report = restored.getByRole("region", { name: "科研评测服务端报告" });
    await expect(report).toBeVisible({ timeout: 15_000 });
    await expect(report.getByRole("listitem")).toHaveCount(1);
    await expect(report).toContainText("范围约束保持·产品运行回放（独立S1）事实");
    await expect(report).not.toContainText("ra-product-scope-retention-s1");
    await expect(report.getByText("constraint_retention", { exact: true })).toBeVisible();
    await expect(report.getByText("topic_continuity", { exact: true })).toBeVisible();
    await expect(report.getByLabel("评测安全账本摘要")).toContainText("回放 1 · Judge 0");
    await expect(report.getByLabel("评测安全账本摘要")).toContainText("1 / 1 案按声明范围核验");
    await expect(report).toContainText("Agent 绑定已核验");
    await expect(report).toContainText("尚不代表 claim / evidence / source / artifact 完整产品血缘");
    await expect(report).toContainText("未发生模型外呼，因此新增 Token 与费用均为 0");
  } finally {
    if (projectId !== null) {
      const current = await query<{ version: number }>(page, token, "researchProjects.byId", { projectId });
      await mutate(page, token, "researchProjects.archive", { projectId, version: current.version });
    }
  }
});
