import { expect, test, type Page } from "@playwright/test";

const e2eBaseUrl = process.env.E2E_BASE_URL;
const apiBaseUrl = process.env.E2E_API_URL
  ?? (e2eBaseUrl ? new URL("/trpc", e2eBaseUrl).toString().replace(/\/$/, "") : "http://127.0.0.1:8787/trpc");

const accounts = {
  user: { username: "121212", password: "121212" },
  expert: { username: "121212expert", password: "121212" },
  admin: { username: "121212admin", password: "121212" }
} as const;

async function login(page: Page, role: keyof typeof accounts) {
  const account = accounts[role];
  await page.goto(`/login?role=${role}`);
  await page.getByPlaceholder(/账号/).fill(account.username);
  await page.getByPlaceholder("输入密码").fill(account.password);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible();
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: /退出(?:专家账号)?/ }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page.locator(".login-link")).toBeVisible();
}

async function currentExpertProfile(page: Page): Promise<{
  id: number;
  userId: number;
  verified: boolean;
  bio: string | null;
  publications: unknown;
  projects: unknown;
}> {
  const result = await page.evaluate(async (apiUrl) => {
    const token = sessionStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${apiUrl}/experts.myProfile`, {
      headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token ?? "" }
    });
    return { status: response.status, body: await response.json() };
  }, apiBaseUrl);
  expect(result.status).toBe(200);
  const payload = result.body as {
    result?: { data?: { id?: number; userId?: number; verified?: boolean; bio?: string | null; publications?: unknown; projects?: unknown } };
  };
  const id = payload.result?.data?.id;
  const userId = payload.result?.data?.userId;
  expect(id, "专家账号必须绑定真实专家档案").toBeGreaterThan(0);
  expect(userId, "专家档案必须绑定真实站内账号").toBeGreaterThan(0);
  return {
    id: id!,
    userId: userId!,
    verified: payload.result?.data?.verified === true,
    bio: payload.result?.data?.bio ?? null,
    publications: payload.result?.data?.publications,
    projects: payload.result?.data?.projects
  };
}

async function updateExpertVerification(page: Page, id: number, verified: boolean) {
  const result = await page.evaluate(async ({ expertId, nextVerified, apiUrl }) => {
    const token = sessionStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${apiUrl}/experts.update`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-local-auth-token": token ?? "" },
      body: JSON.stringify({ id: expertId, verified: nextVerified })
    });
    return { status: response.status, body: await response.text() };
  }, { expertId: id, nextVerified: verified, apiUrl: apiBaseUrl });
  expect(result.status, result.body).toBe(200);
}

async function updateUserRole(page: Page, userId: number, role: "user" | "expert" | "admin") {
  const result = await page.evaluate(async ({ targetUserId, nextRole, apiUrl }) => {
    const token = sessionStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${apiUrl}/localAuth.setRole`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-local-auth-token": token ?? "" },
      body: JSON.stringify({ userId: targetUserId, role: nextRole })
    });
    return { status: response.status, body: await response.text() };
  }, { targetUserId: userId, nextRole: role, apiUrl: apiBaseUrl });
  expect(result.status, result.body).toBe(200);
}

test("专家台权限矩阵：游客和普通用户不可进入，专家与管理员可以进入", async ({ page }) => {
  await page.goto("/expert");
  await expect(page).toHaveURL(/\/login\?.*role=expert/);

  await login(page, "user");
  await page.goto("/expert");
  await expect(page).not.toHaveURL(/\/expert(?:\/|$)/);
  await expect(page.getByRole("heading", { name: "专家工作台" })).toHaveCount(0);
  await signOut(page);

  await login(page, "expert");
  await page.goto("/expert");
  await expect(page.getByRole("heading", { name: "专家工作台" })).toBeVisible();
  const { id: expertId } = await currentExpertProfile(page);
  const fabricatedReply = await page.evaluate(async ({ boundExpertId, apiUrl }) => {
    const token = sessionStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${apiUrl}/consultations.reply`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-local-auth-token": token ?? "" },
      body: JSON.stringify({ sessionId: `expert-${boundExpertId}-user-999999999`, content: "这条伪造消息绝不能落库" })
    });
    return { status: response.status, body: await response.text() };
  }, { boundExpertId: expertId, apiUrl: apiBaseUrl });
  expect(fabricatedReply.status).not.toBe(200);
  expect(fabricatedReply.body).toContain("NOT_FOUND");
  await signOut(page);

  await login(page, "admin");
  await page.goto("/expert");
  await expect(page.getByRole("heading", { name: "专家工作台" })).toBeVisible();
});

test("专家公开安全：已关联但待核验时明确标注状态，不开放咨询，不编造履历与成果数", async ({ page }) => {
  await login(page, "expert");
  const profile = await currentExpertProfile(page);
  await signOut(page);

  if (profile.verified) {
    await login(page, "admin");
    await updateExpertVerification(page, profile.id, false);
    await signOut(page);
  }

  try {
    await page.goto(`/experts/db-expert-${profile.id}`);
    await expect(page.getByLabel("已入驻专家")).toHaveCount(0);
    await expect(page.getByText("专家账号已关联 · 资料待核验", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "暂未开放咨询" })).toBeDisabled();
    await expect(page.getByText(profile.bio?.trim() || "未提供学术简介。", { exact: true })).toBeVisible();
    await expect(page.getByText(`论文 ${Array.isArray(profile.publications) ? profile.publications.length : "未提供"}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`项目 ${Array.isArray(profile.projects) ? profile.projects.length : "未提供"}`, { exact: true })).toBeVisible();
  } finally {
    if (profile.verified) {
      await login(page, "admin");
      await updateUserRole(page, profile.userId, "expert");
      await updateExpertVerification(page, profile.id, true);
    }
  }
});

test("专家撤权即时生效：旧工作台会话下一次同步被踢回登录", async ({ page, browser }) => {
  await login(page, "expert");
  const profile = await currentExpertProfile(page);
  await page.goto("/expert/consultations");
  await expect(page.getByRole("heading", { name: "咨询管理" })).toBeVisible();

  const adminContext = await browser.newContext({ baseURL: e2eBaseUrl ?? "http://127.0.0.1:5173", locale: "zh-CN" });
  const adminPage = await adminContext.newPage();
  await login(adminPage, "admin");
  if (!profile.verified) await updateExpertVerification(adminPage, profile.id, true);

  try {
    await updateExpertVerification(adminPage, profile.id, false);
    await page.reload();
    await expect(page).toHaveURL(/\/login\?reason=kicked/);
    await expect(page.locator(".auth-notice")).toContainText("本设备已自动退出");
  } finally {
    await updateUserRole(adminPage, profile.userId, "expert");
    await updateExpertVerification(adminPage, profile.id, profile.verified);
    await adminContext.close();
  }
});

test("咨询闭环：用户提问、专家回复、用户与管理员均可核验", async ({ page }) => {
  const marker = `e2e-专家台-${Date.now()}`;
  const answer = `${marker}-专业回复`;

  // 专家档案 ID 来自受保护的 myProfile；不依赖开发库或生产库中的固定自增 ID。
  await login(page, "expert");
  const expertProfile = await currentExpertProfile(page);
  const expertId = expertProfile.id;
  await signOut(page);

  // 咨询回归显式建立“已绑定 + 已认证 + 已启用”的前置条件，并在结束后恢复夹具状态。
  // 这既避免依赖开发库偶然状态，也不会绕开生产接口的认证门槛。
  if (!expertProfile.verified) {
    await login(page, "admin");
    await updateExpertVerification(page, expertId, true);
    await signOut(page);
  }

  try {
    await login(page, "user");
    await page.goto(`/experts/db-expert-${expertId}`);
    await page.getByRole("button", { name: "发起咨询" }).click();
    await page.getByTestId("expert-consultation-dialog").locator("textarea").fill(marker);
    const consultationResponse = page.waitForResponse((response) => response.url().includes("experts.consult"));
    await page.getByRole("button", { name: "提交咨询" }).click();
    const consultationResult = await consultationResponse;
    expect(consultationResult.status(), await consultationResult.text()).toBe(200);
    await expect(page.locator(".toast")).toContainText("咨询已发送");
    await signOut(page);

    await login(page, "expert");
    await page.goto("/expert/consultations");
    const thread = page.locator(".consultation-thread", { hasText: marker }).first();
    await expect(thread).toBeVisible();
    await expect(thread.getByText("待回复")).toBeVisible();
    await thread.getByRole("button", { name: "回复", exact: true }).click();
    await page.locator("form.admin-form-preview textarea").fill(answer);
    const replyResponse = page.waitForResponse((response) => response.url().includes("consultations.reply"));
    const refreshedList = page.waitForResponse((response) => response.url().includes("consultations.listAssigned"));
    await page.getByRole("button", { name: "发送回复" }).click();
    expect((await replyResponse).status()).toBe(200);
    expect((await refreshedList).status()).toBe(200);
    const updatedThread = page.locator(".consultation-thread", { hasText: marker }).first();
    await expect(updatedThread).toContainText(answer);
    await expect(updatedThread.getByText("已回复")).toBeVisible();

    const waitingText = await page.locator("[data-consultation-summary]").innerText();
    const waitingCount = Number(waitingText.match(/(\d+)\s*待回复/)?.[1] ?? -1);
    await page.goto("/expert");
    const dashboardCount = Number(await page.locator(".admin-kpis article", { hasText: "待处理咨询" }).locator("b").innerText());
    expect(dashboardCount).toBe(waitingCount);
    await signOut(page);

    await login(page, "user");
    await page.goto("/profile");
    await page.getByRole("button", { name: "反馈记录" }).click();
    await expect(page.locator(".profile-fields")).toContainText(answer);
    await signOut(page);

    await login(page, "admin");
    await page.goto("/admin/consultations");
    await expect(page.locator(".detail-section", { hasText: marker }).first()).toContainText(answer);
  } finally {
    if (!expertProfile.verified) {
      await page.evaluate(() => sessionStorage.clear());
      await login(page, "admin");
      await updateExpertVerification(page, expertId, false);
    }
  }
});
