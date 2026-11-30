import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

type LoginRole = "user" | "expert" | "admin";

const execFileAsync = promisify(execFile);

const ISOLATED_FRONTEND_PORT = "5190";
const ISOLATED_API_PORT = "8790";

function assertLoopback(url: URL, label: string) {
  if (!new Set(["127.0.0.1", "localhost", "::1"]).has(url.hostname)) {
    throw new Error(`${label} 必须指向本机隔离服务，拒绝 ${url.hostname}`);
  }
}

function normalizeApiUrl(raw: string) {
  const url = new URL(raw);
  const path = url.pathname.replace(/\/+$/u, "");
  if (path === "" || path === "/") url.pathname = "/trpc";
  else if (path !== "/trpc") throw new Error(`E2E API 地址必须以 /trpc 结尾，收到 ${url.pathname}`);
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/u, "");
}

const configuredBaseUrl = process.env.E2E_BASE_URL;
if (!configuredBaseUrl) {
  throw new Error("integration-loops-2 是写操作 E2E，必须显式设置 E2E_BASE_URL=http://127.0.0.1:5190；不会默认写入 5173");
}
const e2eBase = new URL(configuredBaseUrl);
assertLoopback(e2eBase, "E2E_BASE_URL");
if (e2eBase.port !== ISOLATED_FRONTEND_PORT) {
  throw new Error(`E2E_BASE_URL 端口 ${e2eBase.port || "默认端口"} 不是受控隔离端口；仅允许 5190/8790`);
}
const configuredApiUrl = process.env.E2E_API_URL ?? process.env.E2E_API_ORIGIN;
const apiBaseUrl = normalizeApiUrl(configuredApiUrl ?? `http://127.0.0.1:${ISOLATED_API_PORT}/trpc`);
const apiUrl = new URL(apiBaseUrl);
assertLoopback(apiUrl, "E2E_API_ORIGIN");
if (apiUrl.port !== ISOLATED_API_PORT) {
  throw new Error(`E2E API 端口 ${apiUrl.port || "默认端口"} 与前端隔离端口 ${e2eBase.port} 不匹配；拒绝写入`);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const runIdFile = resolve(repoRoot, "frontend/test-results/.integration-loops-2-run-id");

function assertRunId(value: string) {
  if (!/^e2e-[a-z0-9-]{12,36}$/u.test(value)) {
    throw new Error(`E2E_RUN_ID 必须是 e2e- 开头的安全标记，收到 ${value}`);
  }
  return value;
}

function resolveRunId() {
  const configured = process.env.E2E_RUN_ID?.trim();
  if (configured) return assertRunId(configured);

  mkdirSync(dirname(runIdFile), { recursive: true });
  const candidate = `e2e-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(runIdFile, candidate, { encoding: "utf8", flag: "wx" });
    return candidate;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return assertRunId(readFileSync(runIdFile, "utf8").trim());
  }
}

// Playwright 会在每次 invocation 前重建 test-results；worker 因失败重启时则复用该文件。
const runId = resolveRunId();
const cleanupScript = resolve(repoRoot, "backend/scripts/cleanup-test-data.ts");
const isolatedDatabaseUrl = process.env.DATABASE_URL;
if (!isolatedDatabaseUrl) {
  throw new Error("integration-loops-2 必须显式设置 DATABASE_URL，且只能指向本机 *_test 数据库");
}
const databaseUrl = new URL(isolatedDatabaseUrl);
assertLoopback(databaseUrl, "DATABASE_URL");
if (databaseUrl.protocol !== "mysql:" || !/_test$/u.test(databaseUrl.pathname.replace(/^\//u, ""))) {
  throw new Error("integration-loops-2 拒绝运行：DATABASE_URL 必须是本机 MySQL *_test 数据库");
}

async function cleanupRun(phase: string) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    "--import", "tsx", cleanupScript, "--e2e-marker", runId
  ], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL, CONFIRM: "yes" },
    maxBuffer: 2 * 1024 * 1024
  });
  if (stderr.trim()) console.warn(stderr.trim());
  const lines = stdout.trim().split("\n").filter(Boolean);
  const result = JSON.parse(lines.at(-1) ?? "{}") as { ok?: boolean; remaining?: number; residue?: Record<string, number> };
  expect(result.ok, `E2E 清理未确认成功：${stdout}`).toBeTruthy();
  expect(result.remaining, `E2E 清理残留：${JSON.stringify(result.residue)}`).toBe(0);
  console.log(`[D-01 cleanup] ${phase} marker=${runId} remaining=${result.remaining} residue=${JSON.stringify(result.residue)}`);
}

const TEST_PASSWORD = process.env.E2E_TEST_ACCOUNT_PASSWORD;
if (!TEST_PASSWORD) {
  throw new Error("integration-loops-2 必须通过 E2E_TEST_ACCOUNT_PASSWORD 注入本地测试账号密码");
}
const NEW_ACCOUNT_PASSWORD = "integration-test-not-a-login-secret";
const TEST_ACCOUNTS: Record<LoginRole, { username: string; role: LoginRole }> = {
  user: { username: "user", role: "user" },
  expert: { username: "expert", role: "expert" },
  admin: { username: "admin", role: "admin" }
};

// 管理员审批是跨页面的后台角色，不应因为每条业务闭环都重新登录而
// 人为触发生产登录限流。管理员会话仍通过真实登录建立，只在本套件内复用。
let adminContext: BrowserContext | null = null;
let adminPage: Page | null = null;

type PublicFixture = {
  expertId: number;
  eventId: number;
  journalId: number;
};

async function publicQuery<T>(page: Page, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(`${apiBaseUrl}/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`);
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  expect(body.result?.data, `${procedure} 返回空数据`).toBeDefined();
  return body.result!.data!;
}

async function resolvePublicFixture(page: Page): Promise<PublicFixture> {
  const experts = await publicQuery<{ items: Array<{ id: number; consultationAvailable: boolean }> }>(page, "experts.list", {
    keyword: "测试专家",
    page: 1,
    pageSize: 100
  });
  const expert = experts.items.find((item) => item.consultationAvailable);
  expect(expert, "本地验收数据库必须有已核验且可咨询的测试专家档案").toBeDefined();

  const events = await publicQuery<{ items: Array<{
    id: number;
    startsAt: string;
    registrationDeadline: string | null;
    capacity: number;
    registrationCount: number;
  }> }>(page, "events.list", { page: 1, pageSize: 100 });
  const now = Date.now();
  const event = events.items.find((item) => {
    const startsAt = Date.parse(item.startsAt);
    const deadline = item.registrationDeadline ? Date.parse(item.registrationDeadline) : 0;
    return startsAt > now && deadline > now && (item.capacity <= 0 || item.registrationCount < item.capacity);
  });
  expect(event, "本地验收数据库必须有未来且未截止的可报名活动").toBeDefined();

  const journals = await publicQuery<{ items: Array<{ id: number }> }>(page, "databases.list", {
    page: 1,
    pageSize: 100,
    type: "journal"
  });
  expect(journals.items[0], "本地验收数据库必须有已发布期刊").toBeDefined();
  return { expertId: expert!.id, eventId: event!.id, journalId: journals.items[0]!.id };
}

// 数据打通闭环（第二批，共六条）：前台提交 → 管理端/专家端队列可见 → 审批生效 → 前台可见。
// 每一条业务写入都显式包含本轮 runId，afterEach 和 afterAll 会清理并验证零残留。
test.use({
  baseURL: e2eBase.origin,
  extraHTTPHeaders: { "x-request-id": runId },
  storageState: { cookies: [], origins: [] }
});

async function login(page: Page, username: string, password: string, role: LoginRole = "user") {
  await page.goto(`/login?role=${role}`);
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill(password);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.locator("button:visible").filter({ hasText: /^退出(?:管理端|专家账号)?$/ }).first()).toBeVisible();
}

async function signOut(page: Page) {
  // 前台、专家工作台和管理端使用不同的可见退出文案；统一按角色布局的
  // 公共前缀定位，避免把测试绑死在某一个壳层的按钮文字上。
  await page.locator("button:visible").filter({ hasText: /^退出(?:管理端|专家账号)?$/ }).first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 5_000 }).toBe("/");
  await expect(page.locator("header.topbar")).toBeVisible();
  await expect(page.getByRole("link", { name: "登录", exact: true })).toBeVisible();
}

async function registerAndActivate(page: Page, input: { username: string; displayName: string; email: string }) {
  await page.goto("/register");
  await page.getByPlaceholder("您的真实姓名").fill(input.displayName);
  await page.getByPlaceholder("用于登录的用户名").fill(input.username);
  await page.getByPlaceholder("用于登录和通知").fill(input.email);
  await page.getByPlaceholder("至少8位字符").fill(NEW_ACCOUNT_PASSWORD);
  await page.getByPlaceholder("再次输入密码").fill(NEW_ACCOUNT_PASSWORD);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: /注册并验证邮箱/ }).click();
  await expect(page).toHaveURL(/\/verify-email/);

  // 生产未配置邮件服务时走受审计的管理员线下核验兜底。
  // 使用独立后台页，避免主页面在用户、专家、管理员之间反复登录，
  // 也避免单设备会话互踢和登录限流污染业务闭环。
  const operator = adminPage;
  expect(operator, "管理员验收会话尚未建立").toBeTruthy();
  await operator!.goto("/admin/users");
  await operator!.getByLabel("搜索用户名、姓名或邮箱").fill(input.username);
  const row = operator!.locator("tr", { hasText: input.username });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "确认邮箱并激活" }).click();
  await expect(row).toContainText("已验证");
  await login(page, input.username, NEW_ACCOUNT_PASSWORD);
}

async function registerRunUser(page: Page, suffix: string) {
  const username = `${runId}-${suffix}`;
  await registerAndActivate(page, {
    username,
    displayName: `闭环测试 ${runId} ${suffix}`,
    email: `${username}@test.cn`
  });
  return username;
}

// 这些用例会写入共享的本地测试库；每个用例结束即清理一次，套件结束再幂等复核一次。
// cleanup-test-data.ts 会拒绝非本机 *_test 数据库，并对 marker 残留做硬断言。
test.beforeAll(async ({ browser }) => {
  await cleanupRun("beforeAll");
  adminContext = await browser.newContext({
    baseURL: e2eBase.origin,
    extraHTTPHeaders: { "x-request-id": runId },
    storageState: { cookies: [], origins: [] }
  });
  adminPage = await adminContext.newPage();
  await login(adminPage, TEST_ACCOUNTS.admin.username, TEST_PASSWORD, TEST_ACCOUNTS.admin.role);
});

test.afterEach(async ({}, testInfo) => {
  await cleanupRun(`afterEach:${testInfo.status}:${testInfo.title}`);
});

test.afterAll(async () => {
  await cleanupRun("afterAll");
  await adminContext?.close();
  adminPage = null;
  adminContext = null;
});

test("咨询闭环：用户发起 → 专家工作台回复 → 用户反馈记录可见", async ({ page }) => {
  const marker = `${runId}-consultation`;
  const username = await registerRunUser(page, "consult-user");
  const fixture = await resolvePublicFixture(page);
  await page.goto(`/experts/db-expert-${fixture.expertId}`);
  await page.getByRole("button", { name: "发起咨询" }).click();
  await page.getByTestId("expert-consultation-dialog").locator("textarea").first().fill(marker);
  await page.getByRole("button", { name: "提交咨询" }).click();
  await expect(page.getByRole("status")).toContainText(/咨询已发送/);
  await signOut(page);

  await login(page, TEST_ACCOUNTS.expert.username, TEST_PASSWORD, TEST_ACCOUNTS.expert.role);
  await page.goto("/expert/consultations");
  const thread = page.locator(".consultation-thread", { hasText: marker }).first();
  await expect(thread).toBeVisible();
  await thread.getByRole("button", { name: "回复" }).click();
  await page.locator("form.admin-form-preview textarea").fill(`${marker}-回复`);
  await page.getByRole("button", { name: /发送回复/ }).click();
  await signOut(page);

  await login(page, username, NEW_ACCOUNT_PASSWORD);
  await page.goto("/profile");
  await page.getByRole("button", { name: "反馈记录" }).click();
  await expect(page.getByTestId("profile-consultations")).toContainText(`${marker}-回复`);
});

test("举报闭环：用户举报资源 → 管理端核验解决", async ({ page }) => {
  const marker = `${runId}-report`;
  await registerRunUser(page, "report-user");
  await page.goto("/resources");
  await page.locator(".resource-card .detail-link").first().click();
  await page.getByRole("button", { name: /纠错或举报/ }).click();
  const reportDialog = page.getByTestId("resource-report-dialog");
  await reportDialog.locator("textarea").fill(marker);
  await reportDialog.getByRole("button", { name: "提交" }).click();
  await expect(page.getByRole("status")).toContainText(/举报已提交/);
  await signOut(page);

  const operator = adminPage;
  expect(operator, "管理员验收会话尚未建立").toBeTruthy();
  await operator!.goto("/admin/feedback");
  await operator!.getByRole("button", { name: "资源举报" }).click();
  const row = operator!.locator("tr", { hasText: marker });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "核验并解决" }).click();
  const resolveForm = operator!.getByRole("dialog", { name: "处理举报" }).locator("form");
  await expect(resolveForm).toBeVisible();
  await resolveForm.locator("textarea").fill(`${marker}-已核验`);
  await resolveForm.getByRole("button", { name: "提交并标记解决" }).click();
  await expect(operator!.locator("tr", { hasText: marker }).getByText("已解决")).toBeVisible();
});

test("报名闭环：用户报名活动 → 管理端审核 → 个人中心已通过", async ({ page }) => {
  // 每次用新账号，保证测试可重复执行（老账号的报名可能已被上一轮审批）
  const username = `${runId}-registration`;
  const displayName = `报名测试 ${runId}`;
  await registerAndActivate(page, { username, displayName, email: `${username}@test.cn` });
  const fixture = await resolvePublicFixture(page);
  await page.goto(`/events/db-event-${fixture.eventId}`);
  await page.getByRole("button", { name: /立即报名|报名参加/ }).first().click();
  const enrollForm = page.locator("form.admin-form-preview");
  await enrollForm.locator('input[type="email"]').fill(`${username}@test.cn`);
  await enrollForm.locator("input").nth(1).fill(`测试学院 ${runId}`);
  await enrollForm.locator("textarea").fill(`报名闭环 ${runId}`);
  await enrollForm.locator(".registration-consent input").check();
  const respPromise = page.waitForResponse((r) => r.url().includes("registrations.enroll"), { timeout: 8000 });
  await page.getByRole("button", { name: "提交报名" }).click();
  const resp = await respPromise;
  expect(resp.status()).toBe(200);
  await expect(page.locator(".app-toast")).toContainText(/报名成功|已报名/, { timeout: 10_000 });
  await expect(page.getByTestId("event-registration-dialog")).toHaveCount(0);
  await signOut(page);

  const operator = adminPage;
  expect(operator, "管理员验收会话尚未建立").toBeTruthy();
  await operator!.goto("/admin/events");
  await operator!.getByRole("button", { name: /报名管理/ }).click();
  const row = operator!.locator("tr", { hasText: displayName }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "通过" }).click();

  await login(page, username, NEW_ACCOUNT_PASSWORD);
  await page.goto("/profile");
  await page.getByRole("button", { name: "报名活动" }).click();
  await expect(page.getByRole("list", { name: "我的活动报名" })).toContainText("已通过");
});

test("成果闭环：用户提交成果 → 管理端通过 → 个人中心已通过", async ({ page }) => {
  const marker = `${runId}-publication`;
  const doi = `10.5555/${runId}`;
  const username = await registerRunUser(page, "publication-user");
  await page.goto("/profile");
  await page.getByRole("button", { name: "学术成果" }).click();
  await page.getByRole("button", { name: "提交成果" }).click();
  const form = page.locator("form.publication-submit-form");
  await form.getByLabel("成果标题").fill(marker);
  await form.getByLabel("学科领域").selectOption({ label: "哲学" });
  await form.getByLabel("作者").fill("测试用户");
  await form.getByLabel("发表载体 / 来源").fill("高校学术成果验收辑刊");
  await form.getByLabel("DOI").fill(doi);
  await form.getByLabel("官方落地页").fill(`https://repository.example.edu/legacy-loop/${runId}`);
  await form.getByLabel("成果摘要").fill("这是旧有成果闭环测试补齐来源核验字段后的自制摘要文本。");
  await page.getByRole("button", { name: /提交审核/ }).click();
  await expect(page.locator(".app-toast")).toContainText(/学术成果已提交/, { timeout: 10_000 });
  await expect(page.getByTestId("publication-submit-dialog")).toHaveCount(0);
  await signOut(page);

  const operator = adminPage;
  expect(operator, "管理员验收会话尚未建立").toBeTruthy();
  await operator!.goto("/admin/publications");
  const row = operator!.locator("tr", { hasText: marker });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "通过" }).click();

  await login(page, username, NEW_ACCOUNT_PASSWORD);
  await page.goto("/profile");
  await page.getByRole("button", { name: "学术成果" }).click();
  const fields = page.locator(".profile-fields");
  await expect(fields).toContainText(marker);
  await expect(fields).toContainText("已通过");
});

test("专家入驻闭环：普通用户申请 → 管理员审批 → 专家身份与公开档案生效", async ({ page }) => {
  const username = `${runId}-expert`;
  const displayName = `专家申请 ${runId}`;
  const institution = `测试大学 ${runId}`;
  const email = `${username}@test.cn`;
  await registerAndActivate(page, { username, displayName, email });
  await page.goto("/profile");
  const applicationPanel = page.getByRole("region", { name: "专家入驻申请状态" });
  await expect(applicationPanel).toBeVisible();
  await applicationPanel.getByRole("button", { name: "申请专家入驻" }).click();
  const applicationDialog = page.getByTestId("expert-application-dialog");
  await applicationDialog.getByLabel("职称").fill(`副教授 ${runId}`);
  await applicationDialog.getByLabel("所在机构").fill(institution);
  await applicationDialog.getByLabel("所属学科").selectOption({ label: "哲学" });
  await applicationDialog.getByLabel("联系邮箱").fill(email);
  await applicationDialog.getByLabel("研究方向").fill(`数字人文、${runId}`);
  await applicationDialog.getByLabel("学术简介").fill(`专家入驻闭环测试 ${runId}`);
  await applicationDialog.getByRole("button", { name: "提交申请" }).click();
  await expect(applicationPanel).toContainText("待审核");
  await signOut(page);

  const operator = adminPage;
  expect(operator, "管理员验收会话尚未建立").toBeTruthy();
  await operator!.goto("/admin/experts");
  const applicationsSection = operator!.getByRole("heading", { name: "专家入驻申请审核" }).locator("..").locator("..");
  const row = applicationsSection.locator("tr", { hasText: institution }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "通过" }).click();
  const reviewDialog = operator!.getByTestId("expert-application-review-dialog");
  await expect(reviewDialog).toBeVisible();
  await reviewDialog.locator("textarea").fill(`已核验 ${runId}`);
  await reviewDialog.getByRole("button", { name: "确认通过" }).click();
  await expect(reviewDialog).toBeHidden();
  await expect(row).toContainText("已通过");

  await login(page, username, NEW_ACCOUNT_PASSWORD, "expert");
  await page.goto("/experts");
  await page.getByPlaceholder("搜索专家、机构或研究方向").fill(displayName);
  const publicCard = page.locator("article.expert-card", { hasText: displayName });
  await expect(publicCard).toBeVisible();
  await expect(publicCard.getByRole("heading")).toContainText(displayName);
  await expect(publicCard).toContainText("已入驻");
  await expect(publicCard.getByRole("link", { name: "AI 咨询" })).toBeVisible();
});

test("期刊评价闭环：用户投稿评价 → 管理端通过 → 期刊详情公开可见", async ({ page }) => {
  const marker = `${runId}-journal-review`;
  await registerRunUser(page, "journal-user");
  const fixture = await resolvePublicFixture(page);
  await page.goto(`/journals/db-journal-${fixture.journalId}`);
  await page.getByRole("button", { name: "发表评价" }).click();
  const form = page.locator("form.admin-form-preview");
  const cycle = `${runId}-cycle`;
  await form.getByPlaceholder(/审稿|周期/).or(form.locator("input").first()).first().fill(cycle);
  const areas = form.locator("textarea");
  await areas.nth(0).fill(`${marker} 录用经验分享。`);
  if (await areas.count() > 1) await areas.nth(1).fill("注意格式规范。");
  await page.getByRole("button", { name: /提交并等待审核/ }).click();
  await signOut(page);

  const operator = adminPage;
  expect(operator, "管理员验收会话尚未建立").toBeTruthy();
  await operator!.goto("/admin/journal-reviews");
  const card = operator!.locator(".admin-review-list > *", { hasText: cycle }).first();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: /通过/ }).click();
  await expect(card.getByText(/已通过|published/).first()).toBeVisible();

  await page.goto(`/journals/db-journal-${fixture.journalId}`);
  await expect(page.locator("body")).toContainText(marker);
});
