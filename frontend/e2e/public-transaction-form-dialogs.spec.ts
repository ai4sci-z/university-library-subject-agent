import { expect, test, type Page, type Route } from "@playwright/test";

const AUTHENTICATED_USER = {
  id: 900501,
  name: "公共事务表单测试用户",
  role: "user" as const
};

const VIEWPORTS = [320, 390] as const;

type PublicTransactionDialogCase = {
  label: string;
  route: string;
  testId: string;
  triggerName: string;
  submitName: string;
};

const dialogCases: PublicTransactionDialogCase[] = [
  {
    label: "活动报名",
    route: "/events/event-001",
    testId: "event-registration-dialog",
    triggerName: "立即报名",
    submitName: "提交报名"
  },
  {
    label: "专家咨询",
    route: "/experts/db-expert-1",
    testId: "expert-consultation-dialog",
    triggerName: "发起咨询",
    submitName: "提交咨询"
  },
  {
    label: "期刊评价",
    route: "/journals/journal-001",
    testId: "journal-review-dialog",
    triggerName: "发表评价",
    submitName: "提交并等待审核"
  },
  {
    label: "资源纠错",
    route: "/resources/res-01-paper",
    testId: "resource-report-dialog",
    triggerName: "发现问题？纠错或举报",
    submitName: "提交"
  },
  {
    label: "首页评价",
    route: "/",
    testId: "home-review-dialog",
    triggerName: "写评价",
    submitName: "提交评价"
  },
  {
    label: "帮助反馈",
    route: "/help",
    testId: "help-feedback-dialog",
    triggerName: "在线反馈",
    submitName: "提交反馈"
  }
];

function procedures(route: Route): string[] {
  const path = decodeURIComponent(new URL(route.request().url()).pathname);
  return (path.split("/trpc/")[1] ?? "").split(",").filter(Boolean);
}

function fixtureFor(procedure: string): unknown {
  if (procedure === "auth.oauthMe") return { user: null };
  if (procedure === "localAuth.currentUser") return AUTHENTICATED_USER;
  if (procedure === "notifications.listMine") return { items: [], unreadTotal: 0 };
  if (procedure === "favorites.listMine") return { items: [] };
  if (procedure === "journalReviews.published") return { items: [] };
  if (procedure === "partners.list") return { items: [] };
  if (procedure === "reviews.featured") return { items: [] };
  if (procedure === "faqs.list") return { items: [], page: 1, pageSize: 100, total: 0 };
  if (procedure === "frontier.list") return { items: [], page: 1, pageSize: 6, total: 0 };
  if (procedure === "experts.byId") {
    return {
      id: 1,
      name: "测试专家",
      title: "教授",
      institution: "测试大学",
      subject: "工学",
      bio: "用于公共事务表单响应式回归。",
      researchAreas: ["人机协同", "智能系统"],
      influenceScore: 88,
      verified: true,
      publicationsCount: 42,
      projectsCount: 7,
      consultationCount: 16,
      consultationAvailable: true,
      residencyStatus: "bound",
      profileSourceName: "测试大学教师主页",
      rightsNote: "测试数据",
      metadataVerifiedAt: "2026-08-25T00:00:00.000Z"
    };
  }
  return null;
}

async function installStableSessionAndRoutes(page: Page) {
  await page.addInitScript((user) => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify(user));
    window.sessionStorage.setItem("library-subject-agent-token", "test-only-public-dialog-session");
  }, AUTHENTICATED_USER);

  await page.route("**/trpc/**", async (route) => {
    const body = procedures(route).map((procedure) => ({
      result: { data: fixtureFor(procedure) }
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body)
    });
  });
}

async function flowMetrics(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector<HTMLElement>("#root");
    return {
      documentHeight: document.documentElement.scrollHeight,
      rootHeight: root?.scrollHeight ?? 0
    };
  });
}

async function waitForStableFlow(page: Page) {
  let previous = await flowMetrics(page);
  await expect.poll(async () => {
    await page.waitForTimeout(50);
    const current = await flowMetrics(page);
    const stable = Math.abs(current.documentHeight - previous.documentHeight) <= 1
      && Math.abs(current.rootHeight - previous.rootHeight) <= 1;
    previous = current;
    return stable;
  }, { message: "记录弹窗基线前页面布局必须稳定" }).toBe(true);
  return flowMetrics(page);
}

async function expectNoHorizontalOverflow(page: Page, testId: string) {
  const overflow = await page.evaluate((dialogTestId) => {
    const scrollingElement = document.scrollingElement ?? document.documentElement;
    const dialog = document.querySelector<HTMLElement>(`[data-testid="${dialogTestId}"]`);
    const dialogRect = dialog?.getBoundingClientRect();
    return {
      viewportWidth: document.documentElement.clientWidth,
      documentWidth: scrollingElement.scrollWidth,
      dialogClientWidth: dialog?.clientWidth ?? 0,
      dialogScrollWidth: dialog?.scrollWidth ?? 0,
      dialogLeft: dialogRect?.left ?? -1,
      dialogRight: dialogRect?.right ?? Number.POSITIVE_INFINITY
    };
  }, testId);

  expect(overflow.documentWidth, "页面不得产生横向滚动").toBeLessThanOrEqual(overflow.viewportWidth + 1);
  expect(overflow.dialogScrollWidth, "弹窗自身不得产生横向溢出").toBeLessThanOrEqual(overflow.dialogClientWidth + 1);
  expect(overflow.dialogLeft, "弹窗左边界不得越出视口").toBeGreaterThanOrEqual(0);
  expect(overflow.dialogRight, "弹窗右边界不得越出视口").toBeLessThanOrEqual(overflow.viewportWidth + 1);
}

async function verifyDialogContract(page: Page, config: PublicTransactionDialogCase, width: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.goto(config.route, { waitUntil: "domcontentloaded" });

  const opener = page.getByRole("button", { name: config.triggerName, exact: true });
  await expect(opener).toBeVisible();
  await expect(opener).toBeEnabled();
  await opener.scrollIntoViewIfNeeded();
  const beforeOpen = await waitForStableFlow(page);

  await opener.click();

  const dialog = page.getByTestId(config.testId);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("role", "dialog");
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(
    await dialog.evaluate((element) => element.closest("#root") === null),
    `${config.label}必须通过 portal 渲染到 #root 外`
  ).toBe(true);

  const afterOpen = await waitForStableFlow(page);
  expect(afterOpen.rootHeight, `${config.label}不得扩展 #root 页面流高度`).toBeLessThanOrEqual(beforeOpen.rootHeight + 1);
  expect(afterOpen.documentHeight, `${config.label}不得扩展文档流高度`).toBeLessThanOrEqual(beforeOpen.documentHeight + 1);

  const footer = dialog.locator(".responsive-form-dialog__actions");
  await expect(footer, `${config.label}必须使用共享 footer`).toBeVisible();
  await expect(footer.getByRole("button", { name: "取消", exact: true })).toBeVisible();
  await expect(footer.getByRole("button", { name: config.submitName, exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page, config.testId);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener, `${config.label}关闭后必须恢复触发按钮焦点`).toBeFocused();
}

test.beforeEach(async ({ page }) => {
  await installStableSessionAndRoutes(page);
});

for (const config of dialogCases) {
  test.describe(config.label, () => {
    for (const width of VIEWPORTS) {
      test(`${width}px 统一使用 ResponsiveFormDialog 契约`, async ({ page }) => {
        await verifyDialogContract(page, config, width);
      });
    }
  });
}

test("活动报名校验提示在模态层上方可见且位于 #root 外", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/events/event-001", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "立即报名", exact: true }).click();

  const dialog = page.getByTestId("event-registration-dialog");
  await dialog.getByLabel("联系邮箱（必填）").fill("student@example.edu.cn");
  await dialog.getByLabel("学校 / 院系（必填）").fill("测试大学图书馆");
  await dialog.getByRole("button", { name: "提交报名", exact: true }).click();

  const toast = page.getByRole("status");
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("请先勾选确认信息真实的选项");
  expect(await toast.evaluate((element) => element.closest("#root") === null)).toBe(true);
  await expect(dialog).toBeVisible();
});
