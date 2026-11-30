import { expect, test, type Page } from "@playwright/test";
import { gotoStable, loginWithCachedSession } from "./helpers/auth";

// 标准部署验收（通用方法）：对任意一次部署的公网/内网地址跑同一套验收。
// 用法：PUBLIC_BASE_URL=https://部署地址 npx playwright test public-acceptance
// 未设置 PUBLIC_BASE_URL 时整组跳过（避免误跑到开发环境）。
const BASE = process.env.PUBLIC_BASE_URL ?? "";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const isLoopbackBaseURL = (baseURL: string) => Boolean(baseURL)
  && LOOPBACK_HOSTS.has(new URL(baseURL).hostname);
const ALLOW_PUBLIC_MUTATIONS = Boolean(BASE) && (
  isLoopbackBaseURL(BASE)
  || process.env.PUBLIC_MUTATING_ACCEPTANCE === "true"
);
// 默认公网验收不创建账号、不写聊天、不触发图谱同步。只有运维明确准备好
// 可回收 canary 并显式设置 PUBLIC_MUTATING_ACCEPTANCE=true 时才注册这些用例。
const mutationTest = ALLOW_PUBLIC_MUTATIONS ? test : test.skip;
const USER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "121212";
const USER_PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "121212";
let activatedEphemeralAccount: { username: string; password: string } | null = null;
test.skip(!BASE, "未设置 PUBLIC_BASE_URL，跳过部署验收");

type PrivilegedRole = "expert" | "admin";
type AcceptanceEnv = Record<string, string | undefined>;
type LoginInput = Parameters<typeof loginWithCachedSession>[1];
type LoginDispatch = (page: Page, input: LoginInput) => Promise<void>;

const PRIVILEGED_CREDENTIAL_KEYS = {
  expert: {
    username: "PUBLIC_EXPERT_USERNAME",
    password: "PUBLIC_EXPERT_PASSWORD",
    label: "专家"
  },
  admin: {
    username: "PUBLIC_ADMIN_USERNAME",
    password: "PUBLIC_ADMIN_PASSWORD",
    label: "管理员"
  }
} as const;

const LOOPBACK_PRIVILEGED_ACCOUNTS = {
  expert: { username: "121212expert", password: "121212" },
  admin: { username: "121212admin", password: "121212" }
} as const;

function requirePrivilegedCredentials(
  role: PrivilegedRole,
  baseURL: string,
  env: AcceptanceEnv = process.env
) {
  const keys = PRIVILEGED_CREDENTIAL_KEYS[role];
  const rawUsername = env[keys.username];
  const rawPassword = env[keys.password];
  const hasUsername = Boolean(rawUsername?.trim());
  const hasPassword = Boolean(rawPassword?.trim());

  if (hasUsername && hasPassword) {
    return { username: rawUsername!, password: rawPassword! };
  }

  // 本机回归可以继续使用仓库的隔离种子账号；公网/内网部署地址绝不猜测
  // 管理员或专家凭证。即使只缺一项也必须失败，不能把显式用户名和种子密码拼接。
  if (!hasUsername && !hasPassword && isLoopbackBaseURL(baseURL)) {
    return LOOPBACK_PRIVILEGED_ACCOUNTS[role];
  }

  const missing = [
    !hasUsername ? keys.username : null,
    !hasPassword ? keys.password : null
  ].filter((key): key is string => Boolean(key));
  throw new Error(
    `[公网验收配置失败] ${keys.label}只读验收必须显式设置 ${missing.join("、")}；已在登录网络请求前终止。`
  );
}

async function loginPrivileged(
  page: Page,
  role: PrivilegedRole,
  options: {
    baseURL?: string;
    env?: AcceptanceEnv;
    dispatch?: LoginDispatch;
  } = {}
) {
  const baseURL = options.baseURL ?? BASE;
  const credentials = requirePrivilegedCredentials(role, baseURL, options.env);
  const dispatch = options.dispatch ?? loginWithCachedSession;
  await dispatch(page, { baseURL, role, ...credentials });
}

const loginUser = (page: Page) => loginWithCachedSession(page, {
  baseURL: BASE, username: USER_USERNAME, password: USER_PASSWORD, role: "user"
});
const loginExpert = (page: Page) => loginPrivileged(page, "expert");
const loginAdmin = (page: Page) => loginPrivileged(page, "admin");

test("凭证安全契约：公网缺少管理员或专家显式凭证时零登录请求", async ({ page }) => {
  const loginRequests: string[] = [];
  page.on("request", (request) => {
    if (/\/trpc\/localAuth\.login(?:\?|$)/.test(request.url())) loginRequests.push(request.url());
  });

  for (const role of ["expert", "admin"] as const) {
    let loginDispatches = 0;
    await expect(loginPrivileged(page, role, {
      baseURL: "https://public-acceptance.invalid",
      env: {},
      dispatch: async () => { loginDispatches += 1; }
    })).rejects.toThrow(/必须显式设置 PUBLIC_(EXPERT|ADMIN)_USERNAME、PUBLIC_(EXPERT|ADMIN)_PASSWORD/);
    expect(loginDispatches, `${role} 缺凭证时不得进入登录分派`).toBe(0);
  }

  expect(loginRequests, "缺凭证时不得向公网发出管理员或专家登录请求").toEqual([]);
});

test("凭证安全契约：显式管理员与专家凭证可进入只读验收登录分派", async ({ page }) => {
  const dispatched: Array<{ role: string; username: string; passwordMatched: boolean }> = [];
  const env = {
    PUBLIC_EXPERT_USERNAME: "explicit-expert",
    PUBLIC_EXPERT_PASSWORD: "test-explicit-expert-password",
    PUBLIC_ADMIN_USERNAME: "explicit-admin",
    PUBLIC_ADMIN_PASSWORD: "test-explicit-admin-password"
  };

  for (const role of ["expert", "admin"] as const) {
    await loginPrivileged(page, role, {
      baseURL: "https://public-acceptance.invalid",
      env,
      dispatch: async (_page, input) => {
        dispatched.push({
          role: input.role ?? "user",
          username: input.username,
          passwordMatched: input.password === env[`PUBLIC_${role.toUpperCase()}_PASSWORD` as keyof typeof env]
        });
      }
    });
  }

  expect(dispatched).toEqual([
    { role: "expert", username: "explicit-expert", passwordMatched: true },
    { role: "admin", username: "explicit-admin", passwordMatched: true }
  ]);
});

async function selectChatModel(page: Page, label: string) {
  await page.locator(".model-trigger").click();
  const family = page.locator(".model-family").filter({
    has: page.locator(":scope > button", { hasText: "DeepSeek" })
  });
  await family.locator(":scope > button").click();
  const option = family.getByText(label, { exact: true }).locator("..");
  await expect(option).toBeEnabled();
  await option.click();
  await expect(page.locator(".model-trigger")).toContainText(label);
}

test("验收①：首页可达且关键区块渲染", async ({ page }) => {
  await page.goto(BASE);
  await expect(page.locator(".hero-glass h1")).toContainText("智联学科资源");
  await expect(page.locator(".discipline-grid a")).toHaveCount(13);
});

test("验收②：测试账号登录成功", async ({ page }) => {
  await loginUser(page);
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible({ timeout: 20_000 });
});

test("验收③：核心数据非空（期刊/资源）", async ({ page }) => {
  await page.goto(`${BASE}/journals`);
  await expect(page.locator(".journal-list .journal-main").first()).toBeVisible({ timeout: 20000 });
  await page.goto(`${BASE}/resources`);
  await expect(page.locator(".resource-card").first()).toBeVisible({ timeout: 20000 });
});

mutationTest("验收④：注册新账号后进入邮箱验证流程", async ({ page }) => {
  const name = `e2e${Date.now().toString().slice(-8)}`;
  await page.goto(`${BASE}/register`);
  await page.getByPlaceholder("您的真实姓名").fill("部署验收");
  await page.getByPlaceholder("用于登录的用户名").fill(name);
  await page.getByPlaceholder("用于登录和通知").fill(`${name}@test.cn`);
  await page.getByPlaceholder("至少8位字符").fill("E2ePass888");
  await page.getByPlaceholder("再次输入密码").fill("E2ePass888");
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: /注册并验证邮箱/ }).click();
  await expect(page).toHaveURL(/\/verify-email/);
  await expect(page.getByRole("heading", { name: "验证邮箱" })).toBeVisible({ timeout: 20000 });
});

mutationTest("验收⑤：AI 对话真实可用", async ({ page }) => {
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  await page.getByPlaceholder("请输入你的学术问题…").fill("数字人文常用哪些研究方法？");
  await page.locator(".send-btn").click();
  const assistant = page.locator(".chat-message.assistant").last();
  await expect(assistant).toContainText(/文本挖掘|数字人文|方法/, { timeout: 60000 });
  await expect(assistant).not.toContainText(/正在接入中|调用失败/);
});

test("验收⑥：移动端视口可用（菜单含退出）", async ({ page }) => {
  await loginUser(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: /打开导航菜单/ })).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: /打开导航菜单/ }).click();
  await expect(page.locator(".mobile-nav")).toContainText("个人中心");
  await expect(page.locator(".mobile-nav")).toContainText("退出登录");
});

mutationTest("验收⑦：AI 回答流式打字机显示（含反向代理 SSE 放行）", async ({ page }) => {
  test.setTimeout(90_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  // 问题要足够大，回答才会持续输出若干秒，"边生成边显示"才观察得到
  await page.getByPlaceholder("请输入你的学术问题…").fill("量子计算的基本原理是什么？请分点详细展开，并说明与经典计算的差异");
  await page.locator(".send-btn").click();
  const assistant = page.locator(".chat-message.assistant").last();
  // 流式：内容在生成过程中持续增长（若反向代理缓冲了 SSE，此断言会失败）
  await expect(assistant).not.toBeEmpty({ timeout: 40000 });
  const early = ((await assistant.textContent()) ?? "").length;
  let grew = false;
  for (let round = 0; round < 15 && !grew; round += 1) {
    await page.waitForTimeout(500);
    grew = ((await assistant.textContent()) ?? "").length > early;
  }
  expect(grew, "回答应边生成边显示；若反向代理缓冲了 SSE，这里会失败").toBe(true);
});

test("验收⑧：直接打开或刷新二级地址不白屏（资源路径为绝对路径）", async ({ page }) => {
  const badAssets: string[] = [];
  page.on("response", (response) => {
    const isAsset = response.url().includes("/assets/");
    const isHtml = response.headers()["content-type"]?.includes("text/html") ?? false;
    if (isAsset && isHtml) badAssets.push(response.url());
  });
  await loginAdmin(page);

  // 直接以完整地址打开二级路由（等同用户收藏后再访问，或按 F5 刷新）
  for (const path of ["/admin/analytics", "/admin/llm-ops", "/admin/resources"]) {
    await page.goto(`${BASE}${path}`);
    await expect(page.locator("#root")).not.toBeEmpty({ timeout: 20000 });
  }
  expect(badAssets, "资源请求被 SPA 兜底成 HTML，说明路径解析错了").toEqual([]);
});

test("验收⑨：就绪探针如实报告模型与联网检索可达性", async ({ request }) => {
  // 服务端的活性检查上限为模型 5 秒 + 联网搜索 15 秒；再留 5 秒给传输与序列化，
  // 并给 Playwright 自身留 5 秒输出失败诊断，避免依赖套件隐式的 30 秒默认值。
  test.setTimeout(30_000);
  // 只查数据库的探针会在模型服务挂掉时依然返回正常，把故障藏起来。
  // 这条曾真实发生过：机器休眠导致模型容器退出，探针却一直报 ok。
  const response = await request.get(`${BASE}/api-health/ready`, { timeout: 25_000 });
  const body = await response.json() as { ok: boolean; database: string; model?: string; search?: string };
  expect(body.database).toBe("connected");
  expect(body.model, "探针必须报告模型状态，不能只报数据库").toBeDefined();
  expect(["reachable", "unreachable", "not_configured"]).toContain(body.model);
  expect(body.search, "探针必须区分联网检索可达、真实空结果与上游降级").toBeDefined();
  expect(["reachable", "reachable_empty", "degraded", "unreachable", "not_configured"]).toContain(body.search);
});

test("验收⑩：负责人指定的硅基流动模型出现在选择器", async ({ page }) => {
  await page.goto(`${BASE}/chat`);
  const trigger = page.locator(".model-trigger");
  await expect(trigger).toBeVisible({ timeout: 20000 });
  await trigger.click();

  const qwen = page.locator(".model-family").filter({ has: page.locator(":scope > button", { hasText: "Qwen" }) });
  await qwen.locator(":scope > button").click();
  await expect(qwen.locator(".model-submenu")).toContainText("Qwen3-8B");

  const hunyuan = page.locator(".model-family").filter({ has: page.locator(":scope > button", { hasText: "Hunyuan" }) });
  await hunyuan.locator(":scope > button").click();
  await expect(hunyuan.locator(".model-submenu")).toContainText("Hunyuan-MT-7B");

  const deepSeek = page.locator(".model-family").filter({ has: page.locator(":scope > button", { hasText: "DeepSeek" }) });
  await deepSeek.locator(":scope > button").click();
  await expect(deepSeek.locator(".model-submenu")).toContainText("DeepSeek-R1-8B");
  await expect(deepSeek.locator(".model-submenu")).toContainText("DeepSeek-OCR");

  const glm = page.locator(".model-family").filter({ has: page.locator(":scope > button", { hasText: "GLM" }) });
  await glm.locator(":scope > button").click();
  await expect(glm.locator(".model-submenu")).toContainText("GLM-Z1-9B");

  const paddle = page.locator(".model-family").filter({ has: page.locator(":scope > button", { hasText: "PaddleOCR" }) });
  await paddle.locator(":scope > button").click();
  await expect(paddle.locator(".model-submenu")).toContainText("PaddleOCR-VL-1.5");

  for (const [group, labels] of [
    ["图像生成", ["Kolors"]],
    ["语音识别", ["TeleSpeechASR", "SenseVoiceSmall"]],
    ["向量模型", ["BGE-M3", "BGE Large 中文", "BGE Large English"]],
    ["重排模型", ["BGE Reranker v2 M3"]]
  ] as const) {
    const family = page.locator(".model-family").filter({ has: page.locator(":scope > button", { hasText: group }) });
    await family.locator(":scope > button").click();
    for (const label of labels) {
      const option = family.locator(".model-submenu > button", { hasText: label });
      await expect(option).toContainText("暂不可用");
      await expect(option).toBeDisabled();
    }
  }
});

mutationTest("验收⑪：多轮短追问会承接上一主题", async ({ page }) => {
  test.setTimeout(180_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);

  const ask = async (question: string) => {
    await page.getByPlaceholder("请输入你的学术问题…").fill(question);
    await page.locator(".send-btn").click();
    const answer = page.locator(".chat-message.assistant").last();
    await expect(answer).toContainText(/量子|流体|QCFD/i, { timeout: 90_000 });
    await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 90_000 });
    await expect(answer).not.toContainText(/部分检索引擎暂时受限|本次仅依据实际返回且可核验的来源作答/);
    return answer;
  };

  await ask("什么是量子计算流体力学？");
  const detailed = await ask("详细讲一下");
  await expect(detailed).not.toContainText(/缺少具体对象|无法判断.*主题|想了解哪方面/);
  const confirmed = await ask("是的");
  await expect(confirmed).not.toContainText(/可能指|请问您想了解|字词释义/);
});

test("验收⑫：图谱构建状态公开可观测", async ({ request }) => {
  const response = await request.get(`${BASE}/trpc/graph.buildStatus`);
  expect(response.ok()).toBeTruthy();
  const body = await response.json() as { result?: { data?: { activeVersion?: number; latest?: { status?: string; failed?: boolean } } } };
  expect(body.result?.data?.activeVersion).toBeGreaterThan(0);
  expect(body.result?.data?.latest?.failed).toBe(false);
  expect(["active", "noop"]).toContain(body.result?.data?.latest?.status);
});

test("验收⑬：管理端前沿与成果页仅呈现真实接口状态", async ({ page }) => {
  await loginAdmin(page);

  for (const [path, heading, liveMarker] of [
    ["/admin/frontier", "动态列表", "实时数据"],
    ["/admin/publications", "成果审核列表", "30 秒自动刷新"]
  ] as const) {
    await page.goto(`${BASE}${path}`);
    const panelHead = page.locator(".admin-table .panel-head");
    await expect(panelHead).toContainText(heading, { timeout: 20000 });
    await expect(panelHead).toContainText(liveMarker, { timeout: 20000 });
    await expect(page.locator(".admin-main")).not.toContainText("演示数据");
    await expect(page.locator(".admin-table tbody tr, .admin-table .empty-state").first()).toBeVisible();
  }
});

mutationTest("验收⑭：管理员增量同步无变化时不切换 active 图版本", async ({ page }) => {
  test.setTimeout(120_000);
  await loginAdmin(page);

  const before = await page.request.get(`${BASE}/trpc/graph.buildStatus`).then((response) => response.json()) as { result: { data: { activeVersion: number } } };
  const sync = await page.evaluate(async () => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch("/trpc/graph.sync", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-local-auth-token": token ?? "" },
      body: JSON.stringify({})
    });
    return { status: response.status, body: await response.json() };
  });
  expect(sync.status).toBe(200);
  expect(sync.body.result?.data?.status).toBe("noop");
  expect(sync.body.result?.data?.version).toBe(before.result.data.activeVersion);
});

mutationTest("验收⑮：无邮件供应商时管理员可核验邮箱并激活账号", async ({ page }) => {
  test.setTimeout(60_000);
  const suffix = Date.now().toString().slice(-8);
  const username = `e2evf${suffix}`;
  await page.goto(`${BASE}/register`);
  await page.getByPlaceholder("您的真实姓名").fill(`核验测试${suffix}`);
  await page.getByPlaceholder("用于登录的用户名").fill(username);
  await page.getByPlaceholder("用于登录和通知").fill(`${username}@test.cn`);
  await page.getByPlaceholder("至少8位字符").fill("E2ePass888");
  await page.getByPlaceholder("再次输入密码").fill("E2ePass888");
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: /注册并验证邮箱/ }).click();
  await expect(page).toHaveURL(/\/verify-email/);

  await loginAdmin(page);
  await page.goto(`${BASE}/admin/users`);
  const row = page.locator("tr", { hasText: username });
  await expect(row).toContainText("待验证", { timeout: 20000 });
  await row.getByRole("button", { name: "确认邮箱并激活" }).click();
  await expect(row).toContainText("已验证", { timeout: 20000 });

  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  // 确认按钮会先等待服务端撤销 JWT，再异步导航首页。立即 page.goto 会中断
  // 该请求并让旧管理员会话把登录页重新定向回首页，因此先观察真实退出完成。
  await expect(page.getByRole("link", { name: "登录", exact: true })).toBeVisible({ timeout: 20_000 });
  await gotoStable(page, `${BASE}/login`);
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill("E2ePass888");
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible({ timeout: 20000 });
  activatedEphemeralAccount = { username, password: "E2ePass888" };
});

mutationTest("验收⑯：DeepSeek-V4-Flash-0731 快速通道可见且真实流式回答", async ({ page }) => {
  test.setTimeout(150_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  await selectChatModel(page, "DeepSeek-V4-Flash");
  await page.getByPlaceholder("请输入你的学术问题…").fill("请用一句话说明同行评议对学术研究的作用。");
  const startedAt = Date.now();
  await page.locator(".send-btn").click();
  const answer = page.locator(".chat-message.assistant").last();
  await expect(answer).not.toBeEmpty({ timeout: 60_000 });
  const ttftMs = Date.now() - startedAt;
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 120_000 });
  await expect(answer).toContainText(/同行评议|学术质量|研究质量/);
  await expect(answer).not.toContainText(/正在接入中|调用失败|暂不可用/);
  await test.info().attach("deepseek-fast-ttft.json", {
    body: JSON.stringify({ model: "deepseek-v4-flash", ttftMs }),
    contentType: "application/json"
  });
});

mutationTest("验收⑰：DeepSeek-V4-Flash-0731 深度思考通道可见且真实流式回答", async ({ page }) => {
  test.setTimeout(210_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  await selectChatModel(page, "DeepSeek-V4-Flash 深度思考");
  await page.getByPlaceholder("请输入你的学术问题…").fill("17 乘以 19 等于多少？请只回答结果。");
  const startedAt = Date.now();
  await page.locator(".send-btn").click();
  const answer = page.locator(".chat-message.assistant").last();
  await expect(answer).not.toBeEmpty({ timeout: 90_000 });
  const ttftMs = Date.now() - startedAt;
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 180_000 });
  await expect(answer).toContainText("323");
  await expect(answer).not.toContainText(/reasoning_content|正在接入中|调用失败|暂不可用/);
  await test.info().attach("deepseek-thinking-ttft.json", {
    body: JSON.stringify({ model: "deepseek-v4-flash-thinking", ttftMs }),
    contentType: "application/json"
  });
});

test("验收⑱a：云端普通用户账号可独立登录", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginWithCachedSession(page, {
      baseURL: BASE,
      role: "user",
      username: USER_USERNAME,
      password: USER_PASSWORD
    });
    await expect(page.getByRole("button", { name: "退出" })).toBeVisible({ timeout: 20_000 });
    await expect(page).not.toHaveURL(/\/login(?:\?|$)/);
  } finally {
    await context.close();
  }
});

test("验收⑱b：云端专家账号凭显式凭证独立登录", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginExpert(page);
    await expect(page.getByRole("button", { name: "退出" })).toBeVisible({ timeout: 20_000 });
    await expect(page).not.toHaveURL(/\/login(?:\?|$)/);
  } finally {
    await context.close();
  }
});

test("验收⑱c：云端管理员账号凭显式凭证独立登录", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAdmin(page);
    await expect(page.getByRole("button", { name: "退出" })).toBeVisible({ timeout: 20_000 });
    await expect(page).not.toHaveURL(/\/login(?:\?|$)/);
  } finally {
    await context.close();
  }
});

test("验收⑲：管理端可观测 DeepSeek 用量、首字与缓存指标", async ({ page }) => {
  await loginAdmin(page);
  await gotoStable(page, `${BASE}/admin/llm-ops`);
  await expect(page.getByRole("heading", { name: "问答运行监控" })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".ops-cards")).toContainText("缓存命中率");
  await expect(page.locator(".ops-cards")).toContainText("未命中");
  const deepSeekRow = page.locator(".admin-table tbody tr", { hasText: "deepseek-v4-flash" }).first();
  await expect(deepSeekRow).toContainText("正常", { timeout: 20_000 });
});

mutationTest("验收⑳：综述概念比较不误触发无关论文调研", async ({ page }) => {
  test.setTimeout(150_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  await selectChatModel(page, "DeepSeek-V4-Flash");
  await page.getByPlaceholder("请输入你的学术问题…").fill("比较系统综述与叙述性综述，给出两项核心差异。");
  await page.locator(".send-btn").click();
  const answer = page.locator(".chat-message.assistant").last();
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 120_000 });
  await expect(answer).toContainText(/系统综述/);
  await expect(answer).toContainText(/叙述性综述/);
  await expect(answer).not.toContainText(/Genome evolution|population genetics|spatial omics|淡水蚌/);
});

mutationTest("验收㉑：DeepSeek-V4-Pro 快速通道可见且真实流式回答", async ({ page }) => {
  test.setTimeout(180_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  await selectChatModel(page, "DeepSeek-V4-Pro");
  await page.getByPlaceholder("请输入你的学术问题…").fill("请只回答：V4 Pro 通道正常。");
  const startedAt = Date.now();
  await page.locator(".send-btn").click();
  const answer = page.locator(".chat-message.assistant").last();
  await expect(answer).not.toBeEmpty({ timeout: 90_000 });
  const ttftMs = Date.now() - startedAt;
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 150_000 });
  await expect(answer).toContainText(/V4 Pro|通道正常/);
  await expect(answer).not.toContainText(/reasoning_content|正在接入中|调用失败|暂不可用/);
  await test.info().attach("deepseek-pro-fast-ttft.json", {
    body: JSON.stringify({ model: "deepseek-v4-pro", ttftMs }),
    contentType: "application/json"
  });
});

mutationTest("验收㉒：DeepSeek-V4-Pro 深度思考通道可见且隐藏思考不进入正文", async ({ page }) => {
  test.setTimeout(240_000);
  await loginUser(page);
  await page.goto(`${BASE}/chat`);
  await selectChatModel(page, "DeepSeek-V4-Pro 深度思考");
  await page.getByPlaceholder("请输入你的学术问题…").fill("23 乘以 17 等于多少？请只回答结果。");
  await page.locator(".send-btn").click();
  const answer = page.locator(".chat-message.assistant").last();
  await expect(answer).not.toBeEmpty({ timeout: 120_000 });
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 210_000 });
  await expect(answer).toContainText("391");
  await expect(answer).not.toContainText(/reasoning_content|正在接入中|调用失败|暂不可用/);
});

test("验收㉓：原生问答与上传接口在业务处理前统一拒绝匿名请求", async ({ request }) => {
  const chat = await request.post(`${BASE}/api/chat/stream`, { data: {} });
  expect(chat.status()).toBe(401);
  await expect(chat.json()).resolves.toEqual({ ok: false, message: "需要登录后访问" });

  const upload = await request.post(`${BASE}/api/research-ingestions/upload?projectId=1&corpusId=1`, {
    data: "x",
    headers: {
      "content-type": "text/plain",
      "content-length": "1",
      "x-file-name": "anonymous.txt",
      "x-idempotency-key": "anonymous-denied",
      "x-license-confirmed": "true"
    }
  });
  expect(upload.status()).toBe(401);
  await expect(upload.json()).resolves.toEqual({ ok: false, message: "需要登录后访问" });
});

mutationTest("验收㉔：显式退出后复制的旧 JWT 也立即失效", async ({ page }) => {
  // 不复用进程内登录缓存：本用例要拿到本次真实登录签发的令牌，并在退出后重放。
  // 完整套件优先使用本轮刚注册并激活的唯一账号，避免 24 项串行验收反复登录
  // 公共账号而主动撞中生产账户限流；单独运行本用例时仍兼容显式公共账号。
  const account = activatedEphemeralAccount ?? { username: USER_USERNAME, password: USER_PASSWORD };
  await page.goto(`${BASE}/login?role=user`);
  await page.getByPlaceholder(/账号/).fill(account.username);
  await page.getByPlaceholder("输入密码").fill(account.password);
  await page.getByLabel("保持登录").check();
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible({ timeout: 20_000 });

  const copiedToken = await page.evaluate(() =>
    localStorage.getItem("library-subject-agent-token")
      ?? sessionStorage.getItem("library-subject-agent-token")
  );
  expect(copiedToken, "真实登录必须签发本地 JWT").toBeTruthy();

  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("link", { name: "登录", exact: true })).toBeVisible({ timeout: 20_000 });

  // 在浏览器上下文里重放，避免 Playwright APIRequest 超时或失败时把
  // Authorization 请求头连同复制的 JWT 写进控制台与 CI 测试产物。
  const replayStatus = await page.evaluate(async ({ token }) => {
    const response = await fetch(
      `/trpc/auth.me?input=${encodeURIComponent(JSON.stringify({ json: null }))}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          "x-local-auth-token": token
        }
      }
    );
    return response.status;
  }, { token: copiedToken! });
  expect(replayStatus, "退出前复制的 JWT 不得继续读取登录态").toBe(401);
});
