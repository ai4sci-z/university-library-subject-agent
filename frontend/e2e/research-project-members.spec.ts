import { expect, test, type Browser, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const BASE = (process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const API_ORIGIN = (process.env.E2E_API_ORIGIN
  ?? (/^https?:\/\/(?:127\.0\.0\.1|localhost):5173$/u.test(BASE) ? "http://127.0.0.1:8787" : BASE)
).replace(/\/$/, "");

const accounts = {
  owner: {
    username: process.env.MEMBER_OWNER_USERNAME ?? "121212",
    password: process.env.MEMBER_OWNER_PASSWORD ?? "121212",
    role: "user" as const
  },
  collaborator: {
    username: process.env.MEMBER_COLLABORATOR_USERNAME ?? "121212admin",
    password: process.env.MEMBER_COLLABORATOR_PASSWORD ?? "121212",
    role: "admin" as const
  }
};

async function login(browser: Browser, account: keyof typeof accounts) {
  const context = await browser.newContext({ baseURL: BASE, locale: "zh-CN" });
  const page = await context.newPage();
  await loginWithCachedSession(page, { baseURL: BASE, ...accounts[account] });
  const token = await page.evaluate(() => localStorage.getItem("library-subject-agent-token") ?? "");
  expect(token).not.toBe("");
  return { context, page, token };
}

async function mutate<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.post(`${API_ORIGIN}/trpc/${procedure}`, {
    headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token },
    data: input
  });
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

async function query<T>(page: Page, token: string, procedure: string, input: unknown): Promise<T> {
  const response = await page.request.get(
    `${API_ORIGIN}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token } }
  );
  const body = await response.json() as { result?: { data?: T }; error?: { message?: string } };
  expect(response.ok(), `${procedure}: ${body.error?.message ?? response.statusText()}`).toBeTruthy();
  return body.result!.data!;
}

test("零模拟成员管理：owner 邀请和降权，viewer 只读，移除后项目即时不可见", async ({ browser }) => {
  const owner = await login(browser, "owner");
  const collaborator = await login(browser, "collaborator");
  const marker = `成员管理-${Date.now()}`;
  let project: { id: number; version: number } | undefined;
  let memberId: number | undefined;

  try {
    project = await mutate(owner.page, owner.token, "researchProjects.create", { title: marker, description: "真实成员 UI 闭环" });
    await owner.page.goto(`/research/${project.id}`);
    const panel = owner.page.getByRole("region", { name: "项目成员" });
    await expect(panel).toBeVisible();
    await expect(panel.getByText("测试用户")).toBeVisible();
    await panel.getByLabel("账号").fill(accounts.collaborator.username);
    await panel.getByLabel("初始角色").selectOption("editor");
    const addResponse = owner.page.waitForResponse((response) => response.url().includes("researchProjects.members.add"));
    await panel.getByRole("button", { name: "邀请成员" }).click();
    expect((await addResponse).status()).toBe(200);
    const collaboratorRow = panel.getByRole("listitem").filter({ hasText: "测试管理员" });
    await expect(collaboratorRow).toBeVisible();
    memberId = Number((await query<{ items: Array<{ id: number; username: string | null }> }>(owner.page, owner.token,
      "researchProjects.members.list", { projectId: project.id })).items.find((item) => item.username === accounts.collaborator.username)?.id);
    expect(memberId).toBeGreaterThan(0);

    await collaborator.page.goto(`/research/${project.id}`);
    await expect(collaborator.page.getByRole("heading", { name: marker })).toBeVisible();
    await expect(collaborator.page.getByRole("region", { name: "项目成员" }).getByRole("button", { name: "邀请成员" })).toHaveCount(0);

    await owner.page.bringToFront();
    await collaboratorRow.getByLabel("调整 测试管理员 的角色").selectOption("viewer");
    await expect.poll(async () => (await query<{ items: Array<{ id: number; role: string }> }>(owner.page, owner.token,
      "researchProjects.members.list", { projectId: project!.id })).items.find((item) => item.id === memberId)?.role).toBe("viewer");

    await collaborator.page.reload();
    const readOnlyPanel = collaborator.page.getByRole("region", { name: "项目成员" });
    await expect(readOnlyPanel).toContainText("成员目录为只读");
    await expect(readOnlyPanel.getByRole("button", { name: "邀请成员" })).toHaveCount(0);
    await expect(collaborator.page.getByRole("button", { name: "当前角色只读" })).toBeDisabled();

    await owner.page.bringToFront();
    await collaboratorRow.getByRole("button", { name: "移除" }).click();
    const dialog = owner.page.getByRole("alertdialog", { name: "移除项目成员" });
    await expect(dialog).toContainText("立即失去项目访问权");
    const removeResponse = owner.page.waitForResponse((response) => response.url().includes("researchProjects.members.remove"));
    await dialog.getByRole("button", { name: "确认移除" }).click();
    expect((await removeResponse).status()).toBe(200);
    memberId = undefined;
    await expect(collaboratorRow).toHaveCount(0);

    await collaborator.page.reload();
    // React Query 会按全局策略重试短暂失败；等待最终 fail-closed 空态，不能在
    // “正在恢复”中间态提前断言。
    await expect(collaborator.page.getByRole("alert")).toContainText("项目不存在或无权访问", { timeout: 20_000 });
    expect(await collaborator.page.locator("main").innerText()).not.toContain("真实成员 UI 闭环");
  } finally {
    if (project) {
      if (memberId) await mutate(owner.page, owner.token, "researchProjects.members.remove", { projectId: project.id, memberId });
      await mutate(owner.page, owner.token, "researchProjects.archive", { projectId: project.id, version: project.version });
    }
    await collaborator.context.close();
    await owner.context.close();
  }
});
