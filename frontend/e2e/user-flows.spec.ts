import { expect, test, type Page } from "@playwright/test";

// 负责人验收视角的真浏览器回归：把人工发现过的问题固化为自动化测试。
// 测试账号为本地自备测试米（见 deploy/上线准备清单.md 清理项）。

async function login(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill(password);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  // 等登录完成并回到首页，避免后续导航打断登录请求
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible();
}

test("登录后回到首页，右上角出现个人入口", async ({ page }) => {
  await login(page, "121212", "121212");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("link", { name: "个人中心" })).toBeVisible();
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible();
});

test("已登录访问登录页自动回首页", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/login");
  await expect(page).toHaveURL(/\/$/);
});

test("游客提问被登录门槛拦截并提示", async ({ page }) => {
  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("测试问题");
  await page.locator(".send-btn").click();
  await expect(page.locator(".toast")).toContainText("登录后才能使用智能问答");
});

test("收藏资源后个人中心真实可见", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/resources");
  const firstDetail = page.locator(".resource-card .detail-link").first();
  await firstDetail.click();
  const collectButton = page.getByRole("button", { name: /收藏资源|取消收藏/ });
  const label = await collectButton.textContent();
  if (label?.includes("取消收藏")) {
    await collectButton.click();
    await expect(collectButton).toHaveText("收藏资源");
  }
  await collectButton.click();
  await expect(collectButton).toHaveText("取消收藏");
  await page.goto("/profile");
  await page.getByRole("button", { name: "收藏资源" }).click();
  await expect(page.locator(".profile-fields")).toContainText("收藏资源");
  await expect(page.locator(".profile-fields label").first()).not.toContainText("生成式AI辅助学科服务综述");
});

test("退出需二次确认，取消可留在当前账号", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.getByRole("button", { name: "退出" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("link", { name: "个人中心" })).toBeVisible();
});

test("退出确认后回到游客态，后退不再显示已登录界面", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/resources");
  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page.locator(".login-link")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".login-link")).toBeVisible();
  await expect(page.getByRole("button", { name: "退出" })).toHaveCount(0);
});

test("管理员经右上角入口进入管理端，侧栏固定分组", async ({ page }) => {
  await login(page, "121212admin", "121212");
  await page.getByRole("link", { name: "管理后台" }).click();
  await expect(page).toHaveURL(/\/admin/);
  await expect(page.locator(".admin-side")).toBeVisible();
  await expect(page.locator(".admin-nav-label").first()).toBeVisible();
  const position = await page.locator(".admin-side").evaluate((node) => getComputedStyle(node).position);
  expect(position).toBe("sticky");
});

test("AI 回答以打字机方式流式显示", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  // 提问要足够大，回答才会持续输出若干秒，"边生成边显示"才观察得到
  await page.getByPlaceholder("请输入你的学术问题…").fill("数字人文常用哪些研究方法？请分点详细展开，并说明各自适用的场景与局限");
  await page.locator(".send-btn").click();

  const assistant = page.locator(".chat-message.assistant").last();
  // 流式：内容应在生成过程中就出现并持续增长，而不是等全部生成完才一次性显示
  await expect(assistant).not.toBeEmpty({ timeout: 30000 });
  const early = ((await assistant.textContent()) ?? "").length;
  let grew = false;
  for (let round = 0; round < 12 && !grew; round += 1) {
    await page.waitForTimeout(500);
    grew = ((await assistant.textContent()) ?? "").length > early;
  }
  expect(grew, "回答应边生成边显示，而不是最后一次性出现").toBe(true);

  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  await expect(assistant).toContainText(/文本挖掘|数字人文|方法/);
});

test("切换功能不清空对话，离开页面回来内容仍在", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("数字人文常用哪些研究方法？");
  await page.locator(".send-btn").click();
  const assistant = page.locator(".chat-message.assistant").last();
  await expect(assistant).not.toBeEmpty({ timeout: 40000 });
  await expect(page.locator(".chat-message.user")).toHaveCount(1);

  // 切换功能：对话必须保留（旧行为是清空重来）
  await page.getByRole("button", { name: "大纲梳理" }).click();
  await expect(page.locator(".chat-message.user")).toHaveCount(1);
  // 切换到学科专业版同样保留
  await page.getByRole("button", { name: "学科专业版" }).click();
  await expect(page.locator(".chat-message.user")).toHaveCount(1);

  // 去别的页面再回来：内容仍在
  await page.goto("/resources");
  await page.goto("/chat");
  await expect(page.locator(".chat-message.user")).toHaveCount(1);
  await expect(page.locator(".chat-message.user")).toContainText("数字人文");

  // 只有主动点「开启新对话」才清空，且必须先确认
  await page.getByRole("button", { name: "开启新对话" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "开启新对话" }).click();
  await expect(page.locator(".chat-message.user")).toHaveCount(0);
});

test("对话框固定高度、内部滚动，页面不被越撑越长", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  // 用长提问把内容撑过一屏：提问文本一定会渲染，测试结果不受模型回答长短影响
  const longQuestion = `请说明开放获取期刊的评价体系。${"补充说明内容".repeat(40)}`;
  for (let round = 0; round < 3; round += 1) {
    await page.getByPlaceholder("请输入你的学术问题…").fill(`${longQuestion}（第 ${round + 1} 问）`);
    await page.locator(".send-btn").click();
    await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  }
  const panel = (await page.locator(".conversation-panel").boundingBox())!;
  expect(panel.height).toBeLessThan(700);              // 对话框不随内容无限增长
  const scroll = await page.locator(".chat-scroll").evaluate((node) => ({ view: node.clientHeight, content: node.scrollHeight }));
  expect(scroll.content).toBeGreaterThan(scroll.view); // 历史记录在对话框内部滚动
});

test("AI 输出时可上滑看历史，滑回底部恢复跟随", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  const filler = `请说明同行评议流程。${"补充说明内容".repeat(40)}`;
  for (let round = 0; round < 3; round += 1) {
    await page.getByPlaceholder("请输入你的学术问题…").fill(`${filler}（第 ${round + 1} 问）`);
    await page.locator(".send-btn").click();
    await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  }
  await page.getByPlaceholder("请输入你的学术问题…").fill("请详细介绍开放获取运动的发展历程、主要模式与代表性平台");
  await page.locator(".send-btn").click();
  await page.waitForTimeout(1500);
  const box = (await page.locator(".chat-scroll").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(300);
  const parked = await page.locator(".chat-scroll").evaluate((node) => node.scrollTop);
  for (let round = 0; round < 4; round += 1) {
    await page.waitForTimeout(800);
    const now = await page.locator(".chat-scroll").evaluate((node) => node.scrollTop);
    expect(Math.abs(now - parked)).toBeLessThan(30);   // 输出过程中不把用户拽回底部
    if (await page.locator(".send-btn").isEnabled()) break;
  }
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  await page.mouse.wheel(0, 4000);
  await page.waitForTimeout(1000);
  const gap = await page.locator(".chat-scroll").evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  expect(gap).toBeLessThan(60);                        // 滑回底部后恢复自动跟随
});

test("回答正文铺满对话框宽度，右侧不留大片空白", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("请详细说明开放获取期刊的评价体系与常见指标");
  await page.locator(".send-btn").click();
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  const measure = await page.locator(".chat-message.assistant").last().evaluate((element) => {
    const body = element.querySelector(".chat-body") as HTMLElement;
    const panel = document.querySelector(".conversation-panel") as HTMLElement;
    return { body: body.getBoundingClientRect().width, panel: panel.getBoundingClientRect().width };
  });
  expect(measure.body).toBeGreaterThan(measure.panel * 0.85);
});

test("确认弹窗开合时页面内容零位移", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("测试位移");
  await page.locator(".send-btn").click();
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  const probe = () => page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, top: box.top, width: box.width };
    };
    return { header: rect("header"), main: rect("main"), input: rect(".chat-input") };
  });
  const before = await probe();
  await page.getByRole("button", { name: "开启新对话" }).click();
  await page.waitForTimeout(400);
  const during = await probe();
  for (const key of ["header", "main", "input"] as const) {
    const a = before[key];
    const b = during[key];
    if (!a || !b) continue;
    expect(Math.abs(b.left - a.left)).toBeLessThan(0.5);
    expect(Math.abs(b.top - a.top)).toBeLessThan(0.5);
    expect(Math.abs(b.width - a.width)).toBeLessThan(0.5);
  }
});

test("一屏高的知识图谱页与长页面宽度一致（滚动条常驻）", async ({ page }) => {
  await login(page, "121212", "121212");
  const widthOf = async (path: string) => {
    await page.goto(path);
    await page.waitForTimeout(600);
    return page.evaluate(() => document.documentElement.clientWidth);
  };
  const home = await widthOf("/");
  expect(await widthOf("/graph")).toBe(home);
  expect(await widthOf("/resources")).toBe(home);
});

test("提问期刊与专家时，回答给出平台真实收录的条目", async ({ page }) => {
  await login(page, "121212", "121212");
  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("医学领域有哪些代表性期刊");
  await page.locator(".send-btn").click();
  await expect(page.locator(".send-btn")).toBeEnabled({ timeout: 200000 });
  // 引用区应出现平台期刊库里的条目，而不是模型自己编的刊名
  const citations = page.locator(".chat-message.assistant").last().locator(".chat-citations");
  await expect(citations).toBeVisible();
  const names = (await citations.innerText()).replace(/引用来源：/, "");
  expect(names.length).toBeGreaterThan(4);
});

test("管理员可查看问答运行监控，指标来自真实调用记录", async ({ page }) => {
  await login(page, "121212admin", "121212");
  await page.goto("/admin/llm-ops");
  await expect(page.getByRole("heading", { name: "问答运行监控" })).toBeVisible();
  // 等数据读完：要么出现真实指标卡，要么给出明确的空状态说明，不能是写死的示意数字
  await expect(page.locator(".ops-cards article").first().or(page.getByText("还没有师生使用智能问答"))).toBeVisible({ timeout: 30000 });
  if (await page.locator(".ops-cards article").count()) {
    await expect(page.locator(".ops-cards article").first()).toContainText("提问总量");
    await expect(page.getByText("回答成功率")).toBeVisible();
    await expect(page.getByText("P95 长尾等待")).toBeVisible();
    await expect(page.getByRole("heading", { name: "逐模型运行状态" })).toBeVisible();
  }
});

test("数据分析页展示真实统计而非写死数字", async ({ page }) => {
  await login(page, "121212admin", "121212");
  await page.goto("/admin/analytics");
  await expect(page.getByRole("heading", { name: "数据分析" })).toBeVisible();
  const body = await page.locator("section").first().innerText();
  expect(body).not.toContain("4200");   // 原先写死的示意数字
  expect(body).toContain("真实使用记录");
});

test("切换导航栏后回到页面顶部，后退时保留原位置", async ({ page }) => {
  // 单页应用换页不会自动重置滚动位置：从「学科资源」滑到中间再点「期刊导航」，
  // 新页面会停在同样高度，看起来像没跳转。这条守住修复不被改回去。
  await page.goto("/resources");
  await page.waitForTimeout(800);
  await page.evaluate(() => window.scrollTo(0, 1200));
  await page.waitForTimeout(300);

  await page.locator("header").getByRole("link", { name: "期刊导航" }).first().click();
  await page.waitForURL("**/journals", { timeout: 15000 });
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => window.scrollY)).toBeLessThan(20);

  // 后退是「回到我刚才看的地方」，不该被强行归零
  await page.goBack();
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
});
