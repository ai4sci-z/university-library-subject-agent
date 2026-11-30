import { expect, test, type Locator, type Page } from "@playwright/test";

const LOGIN_RETURN_PARAM = "returnTo";

function guestAction(container: Locator, name: string) {
  return container.locator("a, button").filter({ hasText: new RegExp(`^${name}$`, "u") });
}

async function expectLoginReturnTarget(page: Page, target: string) {
  await expect.poll(() => {
    const url = new URL(page.url());
    return { pathname: url.pathname, returnTo: url.searchParams.get(LOGIN_RETURN_PARAM) };
  }).toEqual({ pathname: "/login", returnTo: target });
}

async function seedAuthenticatedConversation(page: Page) {
  await page.addInitScript(() => {
    const user = { id: "mobile-action-user", name: "移动端测试用户", role: "user" };
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify(user));
    window.sessionStorage.setItem("library-subject-agent-token", "browser-test-token");
    window.sessionStorage.setItem("library-subject-agent-chat", JSON.stringify({
      userId: user.id,
      sessionId: "mobile-action-session",
      messages: [
        { role: "user", content: "测试窄屏主操作" },
        { role: "assistant", content: "已进入对话状态。" }
      ],
      selectedTool: "",
      mode: "通用版",
      subject: "哲学",
      pending: null
    }));
  });
}

for (const width of [320, 375, 390, 430, 768]) {
  test(`${width}px 未登录问答入口并列展示`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/chat", { waitUntil: "domcontentloaded" });

    const actions = page.locator(".assistant-tip");
    const agentAction = guestAction(actions, "多步骤智能任务");
    const newChatAction = guestAction(actions, "开启新对话");
    await expect(agentAction).toHaveCount(1);
    await expect(newChatAction).toHaveCount(1);
    await expect(agentAction).toBeVisible();
    await expect(newChatAction).toBeVisible();

    const [agentBox, newChatBox, geometry] = await Promise.all([
      agentAction.boundingBox(),
      newChatAction.boundingBox(),
      page.evaluate(() => ({
        viewportWidth: document.documentElement.clientWidth,
        scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth
      }))
    ]);
    expect(agentBox).not.toBeNull();
    expect(newChatBox).not.toBeNull();
    expect(Math.abs(agentBox!.y - newChatBox!.y), "两个入口应位于同一行").toBeLessThanOrEqual(2);
    expect(Math.abs(agentBox!.height - newChatBox!.height), "两个入口应等高").toBeLessThanOrEqual(1);
    expect(agentBox!.height).toBeGreaterThanOrEqual(44);
    expect(newChatBox!.height).toBeGreaterThanOrEqual(44);
    expect(agentBox!.x + agentBox!.width, "两个入口不应重叠").toBeLessThanOrEqual(newChatBox!.x + 1);
    expect(newChatBox!.x + newChatBox!.width, `入口不应超出 ${width}px 视口`).toBeLessThanOrEqual(width + 1);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  });
}

for (const { name, target } of [
  { name: "多步骤智能任务", target: "/agent" },
  { name: "开启新对话", target: "/chat" }
] as const) {
  test(`390px 未登录点击“${name}”进入登录并保留回跳目标`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/chat", { waitUntil: "domcontentloaded" });

    const action = guestAction(page.locator(".assistant-tip"), name);
    await expect(action).toHaveCount(1);
    await action.click();
    await expectLoginReturnTarget(page, target);
  });
}

for (const width of [320, 390, 768]) {
  test(`${width}px 已登录对话态复用同一组并列入口`, async ({ page }) => {
    await seedAuthenticatedConversation(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/chat", { waitUntil: "domcontentloaded" });

    const actions = page.locator(".chat-page.chatting .chat-primary-actions");
    const agentAction = guestAction(actions, "多步骤智能任务");
    const newChatAction = guestAction(actions, "开启新对话");
    const [agentBox, newChatBox] = await Promise.all([agentAction.boundingBox(), newChatAction.boundingBox()]);
    expect(agentBox).not.toBeNull();
    expect(newChatBox).not.toBeNull();
    expect(Math.abs(agentBox!.y - newChatBox!.y)).toBeLessThanOrEqual(2);
    expect(agentBox!.height).toBeGreaterThanOrEqual(44);
    expect(newChatBox!.height).toBeGreaterThanOrEqual(44);
    expect(agentBox!.x + agentBox!.width).toBeLessThanOrEqual(newChatBox!.x + 1);
  });
}
