import { expect, test, type Page, type Route } from "@playwright/test";

type ReplyKind = "feedback" | "report";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

function success(data: unknown) {
  return { result: { data } };
}

function failure(procedure: string) {
  return { error: {
    message: "test-only temporary failure",
    code: -32603,
    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 503, path: procedure }
  } };
}

async function installFeedbackFixture(page: Page) {
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: 9901, name: "反馈回归管理员", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "feedback-failure-fixture");
  });

  const attempts: Record<ReplyKind, number> = { feedback: 0, report: 0 };
  const listRequests: Record<ReplyKind, number> = { feedback: 0, report: 0 };
  const statuses: Record<ReplyKind, "pending" | "resolved"> = { feedback: "pending", report: "pending" };

  await page.route("**/trpc/**", async (route) => {
    const request = route.request();
    const names = procedures(route);
    const responses = names.map((procedure) => {
      if (procedure === "auth.oauthMe") return success({ user: null });
      if (procedure === "localAuth.currentUser") return success({ id: 9901, name: "反馈回归管理员", role: "admin" });
      if (procedure === "feedback.list") {
        listRequests.feedback += 1;
        return success({
          items: [{ id: 401, userId: 1201, title: "测试功能建议", content: "反馈内容", feedbackType: "suggestion", status: statuses.feedback }],
          total: 1, page: 1, pageSize: 20
        });
      }
      if (procedure === "reports.list") {
        listRequests.report += 1;
        return success({
          items: [{ id: 501, resourceId: 2201, reporterId: 1201, reason: "链接失效", description: "举报说明", status: statuses.report }],
          total: 1, page: 1, pageSize: 20
        });
      }
      if (procedure === "feedback.reply" || procedure === "reports.resolve") {
        const kind: ReplyKind = procedure === "feedback.reply" ? "feedback" : "report";
        attempts[kind] += 1;
        if (attempts[kind] === 1) return failure(procedure);
        statuses[kind] = "resolved";
        return success({ ok: true, status: "resolved" });
      }
      return success(null);
    });

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(request.method() === "GET" || new URL(request.url()).searchParams.get("batch") === "1" ? responses : responses[0])
    });
  });

  return { attempts, listRequests };
}

async function assertFailureKeepsDialogAndInput(page: Page, kind: ReplyKind, text: string) {
  const tabName = kind === "feedback" ? "用户反馈" : "资源举报";
  const actionName = kind === "feedback" ? "回复并解决" : "核验并解决";
  const dialogName = kind === "feedback" ? "回复反馈" : "处理举报";
  await page.getByRole("button", { name: tabName, exact: true }).click();
  const row = page.locator("tr").filter({ hasText: kind === "feedback" ? "测试功能建议" : "链接失效" }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: actionName, exact: true }).click();

  const dialog = page.getByRole("dialog", { name: dialogName });
  const textarea = dialog.locator("textarea");
  await textarea.fill(text);
  await dialog.getByRole("button", { name: "提交并标记解决", exact: true }).click();

  await expect(page.getByRole("status")).toContainText("失败");
  await expect(dialog).toBeVisible();
  await expect(textarea).toHaveValue(text);
  return { dialog, textarea, row };
}

test.describe.configure({ retries: 0 });

test("反馈处理失败保留弹窗和说明，重试成功后才关闭并刷新列表", async ({ page }) => {
  const fixture = await installFeedbackFixture(page);
  await page.goto("/admin/feedback");

  const initialListRequests = fixture.listRequests.feedback;
  const { dialog, textarea, row } = await assertFailureKeepsDialogAndInput(page, "feedback", "反馈失败后仍保留的处理说明");
  expect(fixture.attempts.feedback).toBe(1);

  await expect(dialog.getByRole("button", { name: "提交并标记解决", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "提交并标记解决", exact: true }).click();

  await expect(dialog).toHaveCount(0);
  await expect(textarea).toHaveCount(0);
  await expect(row).toContainText("已解决");
  await expect.poll(() => fixture.listRequests.feedback).toBeGreaterThan(initialListRequests);
  expect(fixture.attempts.feedback).toBe(2);
});

test("资源举报处理失败保留弹窗和说明，重试成功后才关闭并刷新列表", async ({ page }) => {
  const fixture = await installFeedbackFixture(page);
  await page.goto("/admin/feedback");

  const initialListRequests = fixture.listRequests.report;
  const { dialog, textarea, row } = await assertFailureKeepsDialogAndInput(page, "report", "举报失败后仍保留的核验说明");
  expect(fixture.attempts.report).toBe(1);

  await expect(dialog.getByRole("button", { name: "提交并标记解决", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "提交并标记解决", exact: true }).click();

  await expect(dialog).toHaveCount(0);
  await expect(textarea).toHaveCount(0);
  await expect(row).toContainText("已解决");
  await expect.poll(() => fixture.listRequests.report).toBeGreaterThan(initialListRequests);
  expect(fixture.attempts.report).toBe(2);
});
