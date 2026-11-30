import { expect, test, type Page, type Route } from "@playwright/test";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

function tRPC(data: unknown) {
  return { result: { data } };
}

async function installSession(page: Page, role: "user" | "admin", initialApplications?: unknown[]) {
  const user = role === "user"
    ? { id: 7101, name: "申请测试用户", role }
    : { id: 7102, name: "申请审核管理员", role };
  await page.addInitScript((sessionUser) => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify(sessionUser));
    sessionStorage.setItem("library-subject-agent-token", "fixture-token");
  }, user);
  let ownApplications = initialApplications ?? [{
    id: 901,
    userId: user.id,
    name: "申请测试用户",
    title: "副教授",
    institution: "测试大学",
    subject: "数字人文",
    bio: "申请简介",
    researchAreas: ["数字人文"],
    email: "applicant@example.test",
    phone: null,
    publications: [],
    degrees: [],
    adminNotes: "请补充学校职称证明后重新提交",
    status: "rejected",
    reviewedBy: 7102,
    createdAt: "2026-10-01T08:00:00.000Z"
  }];
  await page.route("**/trpc/**", async (route) => {
    const body = procedures(route).map((procedure) => {
      if (procedure === "auth.oauthMe") return tRPC({ user: null });
      if (procedure === "localAuth.currentUser") return tRPC(user);
      if (procedure === "localAuth.profile") return tRPC({ user, profile: { school: "测试大学", major: "图书馆学", identity: "student" } });
      if (procedure === "experts.adminList") return tRPC({ items: [], total: 0, page: 1, pageSize: 30 });
      if (procedure === "expertApplications.listMine") return tRPC({ items: ownApplications });
      if (procedure === "expertApplications.submit") {
        ownApplications = [{
          id: 904,
          userId: user.id,
          name: user.name,
          title: "副教授",
          institution: "测试大学",
          subject: "哲学",
          email: "new-applicant@example.test",
          phone: null,
          publications: [],
          degrees: [],
          adminNotes: null,
          status: "pending",
          reviewedBy: null,
          createdAt: "2026-10-01T09:00:00.000Z"
        }];
        return tRPC({ ok: true, id: 904, status: "pending" });
      }
      if (procedure === "expertApplications.list") return tRPC({ items: [
        { id: 901, userId: 7101, name: "待核验申请", title: "副教授", institution: "测试大学", subject: "数字人文", status: "pending", adminNotes: null, accountRole: "user", accountStatus: "active", emailVerifiedAt: "2026-10-01T08:00:00.000Z", canApprove: true },
        { id: 902, userId: 7103, name: "审核中申请", title: "研究员", institution: "测试研究院", subject: "哲学", status: "reviewing", adminNotes: "材料复核中", accountRole: "user", accountStatus: "active", emailVerifiedAt: "2026-10-01T08:00:00.000Z", canApprove: true },
        { id: 903, userId: 7104, name: "已驳回申请", title: "讲师", institution: "测试学院", subject: "教育学", status: "rejected", adminNotes: "请补充证明", accountRole: "user", accountStatus: "active", emailVerifiedAt: "2026-10-01T08:00:00.000Z", canApprove: false }
      ] });
      return tRPC({ items: [] });
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

test("普通用户个人中心显示专家申请状态和审核说明", async ({ page }) => {
  await installSession(page, "user");
  await page.goto("/profile");

  const panel = page.getByRole("region", { name: "专家入驻申请状态" });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("已驳回");
  await expect(panel).toContainText("请补充学校职称证明后重新提交");
  await expect(page.locator(".profile-application-item")).toHaveCount(1);
});

test("普通用户可在个人中心提交一次专家申请", async ({ page }) => {
  await installSession(page, "user", []);
  await page.goto("/profile");

  await page.getByRole("button", { name: "申请专家入驻" }).click();
  const dialog = page.getByTestId("expert-application-dialog");
  await dialog.getByLabel("职称").fill("副教授");
  await dialog.getByLabel("所在机构").fill("测试大学");
  await dialog.getByLabel("所属学科").selectOption("哲学");
  await dialog.getByLabel("联系邮箱").fill("new-applicant@example.test");
  await dialog.getByLabel("研究方向").fill("数字人文、知识组织");
  await dialog.getByRole("button", { name: "提交申请" }).click();

  const panel = page.getByRole("region", { name: "专家入驻申请状态" });
  await expect(panel).toContainText("待审核");
  await expect(panel.getByRole("button", { name: "申请专家入驻" })).toHaveCount(0);
});

test("管理员申请审核列表区分审核状态并显示审核说明", async ({ page }) => {
  await installSession(page, "admin");
  await page.goto("/admin/experts");

  const panel = page.getByRole("heading", { name: "专家入驻申请审核" }).locator(".." ).locator("..");
  await expect(panel).toContainText("待审核");
  await expect(panel).toContainText("审核中");
  await expect(panel).toContainText("已驳回");
  await expect(panel).toContainText("材料复核中");
  await expect(panel.getByRole("button", { name: "通过" })).toHaveCount(2);
  await expect(panel.getByText("请补充证明")).toBeVisible();
});

test("管理员审核专家申请使用真实说明，驳回原因必填", async ({ page }) => {
  await installSession(page, "admin");
  await page.goto("/admin/experts");

  const panel = page.getByRole("heading", { name: "专家入驻申请审核" }).locator("..").locator("..");
  const rejectDialog = page.getByTestId("expert-application-review-dialog");
  await panel.locator("tr", { hasText: "待核验申请" }).getByRole("button", { name: "驳回" }).click();
  await expect(rejectDialog).toBeVisible();
  await expect(rejectDialog.getByRole("button", { name: "确认驳回" })).toBeDisabled();
  await rejectDialog.locator("textarea").fill("请补充学校职称证明");
  await rejectDialog.getByRole("button", { name: "确认驳回" }).click();
  await expect(rejectDialog).toBeHidden();

  const approveRow = panel.locator("tr", { hasText: "审核中申请" });
  await approveRow.getByRole("button", { name: "通过" }).click();
  await expect(page.getByTestId("expert-application-review-dialog")).toContainText("审核说明");
  await page.getByTestId("expert-application-review-dialog").locator("textarea").fill("已核验学校公开主页与职称材料");
  await page.getByTestId("expert-application-review-dialog").getByRole("button", { name: "确认通过" }).click();
  await expect(page.getByTestId("expert-application-review-dialog")).toBeHidden();
});
