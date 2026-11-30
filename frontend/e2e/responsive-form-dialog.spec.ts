import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loginWithCachedSession } from "./helpers/auth";

const ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "Admin123!";
const USER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "user";
const USER_PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "User12345!";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function login(page: Page, role: "admin" | "user") {
  await loginWithCachedSession(page, role === "admin"
    ? { username: ADMIN_USERNAME, password: ADMIN_PASSWORD, role }
    : { username: USER_USERNAME, password: USER_PASSWORD, role });
}

async function expectNoPageOverflow(page: Page) {
  const widths = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth
  }));
  expect(widths.document, "页面不得产生视口级横向滚动").toBeLessThanOrEqual(widths.viewport + 1);
}

async function expectDialogShell(page: Page, dialog: Locator) {
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(220);
  await expect(dialog).toHaveAttribute("role", "dialog");
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(await dialog.evaluate((element) => element.closest("#root") === null), "弹窗必须通过 portal 脱离页面布局根节点").toBe(true);
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(10);
  expect(box!.x + box!.width).toBeLessThanOrEqual(380);
  expect(box!.y).toBeGreaterThanOrEqual(10);
  expect(box!.y + box!.height).toBeLessThanOrEqual(834);
  const bodyLocked = await page.evaluate(() => {
    const style = getComputedStyle(document.body);
    return document.body.hasAttribute("data-scroll-locked") || style.overflow === "hidden" || style.overflowY === "hidden";
  });
  expect(bodyLocked, "打开弹窗后必须锁定背景滚动").toBe(true);
  await expect(page.locator(".responsive-form-dialog__actions")).toBeVisible();
}

test("AdminExperts 390px 使用 portal 弹窗且 Escape 关闭后恢复焦点", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin/experts", { waitUntil: "domcontentloaded" });
  const opener = page.getByRole("button", { name: /新增专家/ });
  await opener.click();

  const dialog = page.getByRole("dialog", { name: "新增专家" });
  await expectDialogShell(page, dialog);
  await expect(dialog.getByLabel("姓名")).toBeFocused();
  await expectNoPageOverflow(page);

  const scrollBody = dialog.locator(".responsive-form-dialog__body");
  expect(await scrollBody.evaluate((element) => element.scrollHeight > element.clientHeight), "专家长表单正文应独立滚动").toBe(true);
  await scrollBody.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(dialog.getByRole("button", { name: "保存", exact: true })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("AdminHelp 新增按钮与长表单在 390px 内对齐且 actions 固定可见", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin/help", { waitUntil: "domcontentloaded" });
  const opener = page.getByRole("button", { name: /新增帮助文章/ });
  const openerBox = await opener.boundingBox();
  expect(openerBox).not.toBeNull();
  expect(openerBox!.x + openerBox!.width).toBeLessThanOrEqual(390);
  expect(openerBox!.width).toBeGreaterThanOrEqual(280);
  expect(openerBox!.height).toBeGreaterThanOrEqual(44);
  await opener.click();

  const dialog = page.getByRole("dialog", { name: "新增帮助文章" });
  await expectDialogShell(page, dialog);
  const scrollBody = dialog.locator(".responsive-form-dialog__body");
  expect(await scrollBody.evaluate((element) => element.scrollHeight > element.clientHeight), "帮助长表单正文应独立滚动").toBe(true);
  await scrollBody.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const saveButton = dialog.getByRole("button", { name: "保存文章" });
  await expect(saveButton).toBeVisible();
  const saveBox = await saveButton.boundingBox();
  expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(844);
  await expectNoPageOverflow(page);

  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
  await expect(opener).toBeFocused();
});

test("Profile 提交学术成果使用 modal 且不会推长页面正文", async ({ page }) => {
  await login(page, "user");
  await page.goto("/profile", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "学术成果" }).click();
  const heightBefore = await page.evaluate(() => document.documentElement.scrollHeight);
  const opener = page.getByRole("button", { name: "提交成果" });
  await opener.click();

  const dialog = page.getByRole("dialog", { name: "登记论文成果" });
  await expectDialogShell(page, dialog);
  await expect(dialog.locator("form.publication-submit-form")).toHaveCount(1);
  const heightAfter = await page.evaluate(() => document.documentElement.scrollHeight);
  expect(heightAfter, "portal 弹窗不能增加 Profile 页面流高度").toBeLessThanOrEqual(heightBefore + 1);
  await expectNoPageOverflow(page);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("AdminConsultations 在 320/390px 使用消息卡片且回复复用共享外壳", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin/consultations", { waitUntil: "domcontentloaded" });

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expectNoPageOverflow(page);
    const sessions = page.locator(".admin-consultation-session");
    for (let index = 0; index < await sessions.count(); index += 1) {
      const box = await sessions.nth(index).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
      await expect(sessions.nth(index).locator("table")).toHaveCount(0);
      const messages = sessions.nth(index).locator(".admin-consultation-message");
      if (await messages.count()) await expect(messages.first().locator("p")).toBeVisible();
    }
  }

  const source = await readFile(new URL("../src/pages/admin/AdminConsultations.tsx", import.meta.url), "utf8");
  expect(source).toContain("ResponsiveFormDialog");
  expect(source).not.toContain("admin-modal-backdrop");
  expect(source).toMatch(/value=\{replyContent\}/);
  expect(source).toContain("const content = replyContent.trim()");
  expect(source).toContain("api.consultations.reply.mutate(input)");
  expect(source).not.toContain("专家已收到咨询，将结合研究方向给出进一步建议");

  const profileSource = await readFile(new URL("../src/pages/Profile.tsx", import.meta.url), "utf8");
  expect(profileSource).not.toContain("item.content.length > 60");
  expect(profileSource).toContain("item.role === \"expert\" ? \"专家回复\" : \"我的咨询\"");

  await page.setViewportSize({ width: 390, height: 844 });
  const replyButton = page.getByRole("button", { name: "回复", exact: true }).first();
  if (await replyButton.count()) {
    await replyButton.click();
    await expectDialogShell(page, page.getByRole("dialog", { name: /回复用户/ }));
    await expectNoPageOverflow(page);
  }
});

test("一次性临时密码弹窗只能确认关闭且 footer 按钮获得焦点", async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "qa-admin", name: "弹窗测试管理员", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "test-only-admin-session");
  });
  await page.route("**/trpc/**", async (route) => {
    const procedures = decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    const results = procedures.map((procedure) => ({ result: { data:
      procedure === "auth.oauthMe" ? { user: null }
        : procedure === "localAuth.currentUser" ? { id: "qa-admin", name: "弹窗测试管理员", role: "admin" }
          : procedure === "localAuth.listUsers" ? { items: [{
            id: 24,
            userId: 24,
            displayName: "测试用户",
            username: "student",
            email: "student@example.edu.cn",
            source: "local",
            emailVerifiedAt: "2026-08-24T00:00:00.000Z",
            status: "active",
            role: "user"
          }], total: 1 }
              : procedure === "localAuth.adminResetPassword" ? { tempPassword: "TempOnly#123" }
                : procedure === "localAuth.setStatus" ? { ok: true, userId: 24, status: "disabled" }
              : procedure === "notifications.listMine" ? []
                : null } }));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });

  await page.goto("/admin/users");
  await page.getByRole("button", { name: "重置密码" }).click();
  await page.getByRole("button", { name: "确认重置" }).click();

  const dialog = page.getByRole("dialog", { name: "密码已重置" });
  const acknowledgement = dialog.getByRole("button", { name: "我已记录" });
  await expect(dialog).toBeVisible();
  await expect(acknowledgement).toBeFocused();
  await expect(dialog.getByRole("button", { name: "关闭弹窗" })).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.locator(".responsive-form-dialog__overlay").click({ position: { x: 4, y: 4 } });
  await expect(dialog).toBeVisible();

  await acknowledgement.click();
  await expect(dialog).toHaveCount(0);

  const statusRequest = page.waitForRequest((request) => request.url().includes("localAuth.setStatus"));
  await page.getByRole("button", { name: "停用账号" }).click();
  await expect(page.getByRole("alertdialog", { name: "停用用户账号" })).toBeVisible();
  await page.getByRole("button", { name: "确认停用" }).click();
  const statusPayload = (await statusRequest).postDataJSON();
  const firstStatusItem = Array.isArray(statusPayload)
    ? statusPayload[0]
    : (statusPayload && typeof statusPayload === "object" && "0" in statusPayload
      ? (statusPayload as Record<string, unknown>)["0"]
      : statusPayload);
  const statusInput = firstStatusItem && typeof firstStatusItem === "object" && "json" in firstStatusItem
    ? (firstStatusItem as { json?: unknown }).json
    : firstStatusItem;
  expect(statusInput).toMatchObject({ status: "disabled", userId: 24 });
  await expect(page.getByText("账号已停用，旧登录会话已失效。", { exact: true })).toBeVisible();
});

test("指定管理表单全部复用 ResponsiveFormDialog 且不回退旧遮罩", async () => {
  const modules = [
    "AdminConsultations", "AdminEvents", "AdminExperts", "AdminFeedback",
    "AdminFriendLinks", "AdminFrontier", "AdminHelp", "AdminJournalReviews",
    "AdminJournals", "AdminPartners", "AdminResources", "AdminUsers"
  ];
  for (const moduleName of modules) {
    const source = await readFile(new URL(`../src/pages/admin/${moduleName}.tsx`, import.meta.url), "utf8");
    expect(source, `${moduleName} 必须复用共享弹窗`).toContain("ResponsiveFormDialog");
    expect(source, `${moduleName} 不得重新引入旧遮罩`).not.toContain("admin-modal-backdrop");
  }
  const expertConsultations = await readFile(new URL("../src/pages/expert/ExpertConsultations.tsx", import.meta.url), "utf8");
  expect(expertConsultations).toContain("ResponsiveFormDialog");
  expect(expertConsultations).not.toContain("admin-modal-backdrop");
});
