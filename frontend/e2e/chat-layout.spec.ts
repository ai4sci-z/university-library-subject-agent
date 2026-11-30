import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

async function loginAsUser(page: Page) {
  await loginWithCachedSession(page, {
    username: process.env.PUBLIC_USER_USERNAME ?? "user",
    password: process.env.PUBLIC_USER_PASSWORD ?? "User12345!",
    role: "user"
  });
}

async function openConversation(page: Page) {
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  const input = page.getByPlaceholder("请输入你的学术问题…");
  await input.fill("测试聊天页布局");
  await page.locator(".send-btn").click();
  await expect(page.locator(".chat-page")).toHaveClass(/chatting/);
  await expect(page.locator(".chat-banner")).toHaveCount(0);
  await expect(page.locator(".conversation-panel")).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await loginAsUser(page);
});

test("对话开始后隐藏横幅、工具区上移且回答可复制", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openConversation(page);

  const tools = page.locator(".chat-side");
  const conversation = page.locator(".conversation-panel");
  const [toolBox, conversationBox] = await Promise.all([tools.boundingBox(), conversation.boundingBox()]);
  expect(toolBox).not.toBeNull();
  expect(conversationBox).not.toBeNull();
  expect(toolBox!.y + toolBox!.height).toBeLessThanOrEqual(conversationBox!.y + 2);
  expect(Math.abs(toolBox!.width - conversationBox!.width)).toBeLessThanOrEqual(2);

  const answer = page.locator(".chat-message.assistant").last();
  await expect(answer).toBeVisible({ timeout: 60_000 });
  await answer.hover();
  await expect(answer.locator(".chat-copy")).toBeVisible();
  await answer.locator(".chat-copy").click();
  await expect(answer.locator(".chat-copy")).toHaveText("已复制");
  const copiedText = await page.evaluate(async () => {
    if (!navigator.clipboard?.readText) return null;
    return navigator.clipboard.readText();
  });
  if (copiedText !== null) expect(copiedText.trim().length).toBeGreaterThan(0);
});

for (const width of [1024, 1280, 1600]) {
  test(`${width}px 顶部控制条分层清晰且控件不挤压`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openConversation(page);
    await page.getByRole("button", { name: "学科专业版", exact: true }).click();
    await page.getByLabel("专业学科").selectOption({ label: "经济学" });

    const geometry = await page.evaluate(() => {
      const rect = (selector: string) => {
        const value = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
        if (!value) throw new Error(`missing ${selector}`);
        return { left: value.left, top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height };
      };
      const toolbar = rect(".chat-page.chatting > .chat-side");
      const primary = rect(".chat-primary-actions");
      const modes = rect(".mode-tabs");
      const tools = rect(".tool-grid");
      const label = rect(".subject-mode-select > span");
      const select = rect(".subject-mode-select select");
      const toolWidths = Array.from(document.querySelectorAll<HTMLElement>(".tool-grid .tool-card"))
        .map((element) => element.getBoundingClientRect().width);
      return { toolbar, primary, modes, tools, label, select, toolWidths };
    });

    expect(geometry.primary.right).toBeLessThanOrEqual(geometry.modes.left - 7);
    expect(Math.abs(geometry.primary.top - geometry.modes.top)).toBeLessThanOrEqual(2);
    expect(geometry.tools.top).toBeGreaterThanOrEqual(Math.max(geometry.primary.bottom, geometry.modes.bottom) + 7);
    expect(geometry.label.right).toBeLessThanOrEqual(geometry.select.left - 5);
    expect(geometry.toolbar.left).toBeLessThanOrEqual(geometry.primary.left);
    expect(geometry.modes.right).toBeLessThanOrEqual(geometry.toolbar.right + 1);
    expect(Math.max(...geometry.toolWidths) - Math.min(...geometry.toolWidths)).toBeLessThanOrEqual(1);
  });
}

test("鼠标从模型家族移入二级菜单时不会被后续家族抢占", async ({ page }) => {
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  await page.locator(".model-trigger").click();
  const deepSeek = page.locator(".model-family").filter({
    has: page.locator(":scope > button", { hasText: "DeepSeek" })
  });
  await deepSeek.locator(":scope > button").click();
  const pro = deepSeek.getByText("DeepSeek-V4-Pro", { exact: true }).locator("..");

  await expect(pro).toBeVisible();
  await pro.hover();
  await expect(deepSeek.locator(":scope > button")).toHaveAttribute("aria-expanded", "true");
  await pro.click();
  await expect(page.locator(".model-trigger")).toContainText("DeepSeek-V4-Pro");
});

for (const width of [320, 360, 390, 412]) {
  test(`${width}px 对话布局无横向溢出且关键控件可触摸`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openConversation(page);

    const geometry = await page.evaluate(() => {
      const viewportWidth = document.documentElement.clientWidth;
      const controls = Array.from(document.querySelectorAll<HTMLElement>(
        ".chat-page.chatting .side-new-chat, .chat-page.chatting .tool-card, .chat-page.chatting .mode-tabs button, .chat-copy"
      ));
      return {
        viewportWidth,
        scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth,
        overflowing: Array.from(document.querySelectorAll<HTMLElement>("body *"))
          .map((element) => ({ label: element.className || element.tagName, rect: element.getBoundingClientRect() }))
          .filter(({ rect }) => rect.left < -1 || rect.right > viewportWidth + 1)
          .slice(0, 10)
          .map(({ label, rect }) => `${label}:${Math.round(rect.left)}..${Math.round(rect.right)}`),
        undersized: controls
          .map((element) => ({ label: element.innerText || element.getAttribute("aria-label") || element.tagName, rect: element.getBoundingClientRect() }))
          .filter(({ rect }) => rect.width < 40 || rect.height < 40)
          .map(({ label, rect }) => `${label}:${Math.round(rect.width)}x${Math.round(rect.height)}`)
      };
    });

    expect(geometry.scrollWidth, geometry.overflowing.join("\n")).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.undersized).toEqual([]);
  });
}
