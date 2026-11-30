import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";
import { requireLocalMutatingTarget } from "./helpers/mutating-target";

requireLocalMutatingTarget(process.env.E2E_BASE_URL, "学术研讨会纵向闭环 E2E");

test("学术研讨会由管理端完整维护到公开详情并可归档恢复", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  const marker = `e2e-学术研讨会-${Date.now()}`;
  const official = `https://seminar.example.edu/${Date.now()}`;
  const context = await browser.newContext({ baseURL });
  const admin = await context.newPage();
  await loginWithCachedSession(admin, {
    username: process.env.PUBLIC_ADMIN_USERNAME ?? "121212admin",
    password: process.env.PUBLIC_ADMIN_PASSWORD ?? "121212",
    role: "admin"
  });
  await admin.goto("/admin/events");
  await admin.getByRole("button", { name: /添加活动/ }).click();
  const dialog = admin.getByRole("dialog", { name: "添加活动" });
  await dialog.getByLabel("活动名称").fill(marker);
  await dialog.getByLabel("学科").selectOption({ label: "交叉学科" });
  await dialog.getByLabel("类型").selectOption({ label: "学术研讨会" });
  await dialog.getByLabel("开始时间（北京时间）", { exact: true }).fill("2033-09-01T09:00:00");
  await dialog.getByLabel("结束时间（北京时间，可选）", { exact: true }).fill("2033-09-01T17:00:00");
  await dialog.getByLabel("报名截止时间（北京时间）", { exact: true }).fill("2033-08-28T23:59:00");
  await dialog.getByLabel("地点").fill("高校研究院研讨室");
  await dialog.getByLabel("活动容量").fill("40");
  await dialog.getByLabel("主办方").fill("高校研究院");
  await dialog.getByLabel("承办 / 协办机构").fill("高校图书馆");
  await dialog.getByLabel("活动官网").fill(official);
  await dialog.getByLabel("官方通知").fill(`${official}/notice`);
  await dialog.getByLabel("报名入口").fill(`${official}/apply`);
  await dialog.getByLabel("材料入口").fill(`${official}/materials`);
  await dialog.getByLabel("费用说明").fill("免费");
  await dialog.getByLabel("联系渠道").fill("seminar@example.edu");
  await dialog.getByLabel("活动介绍").fill("自制学术研讨会验收内容，不包含第三方全文。");
  await dialog.getByLabel("参与方式", { exact: true }).fill("申请审核通过后参加，受邀者须完成预读。");
  await dialog.getByLabel("活动日程（每行一项）").fill("研究问题界定\n专题报告与学术评议\n集中讨论与总结");
  await dialog.getByLabel("嘉宾 / 评委 / 主讲人（每行一项）").fill("李老师 · 高校研究院 · 报告人\n王老师 · 高校图书馆 · 评议人");
  await dialog.getByLabel("信息来源").fill("高校研究院学术研讨会官网");
  await dialog.getByLabel("来源链接").fill(`${official}/notice`);
  await dialog.getByLabel("研讨会参与方式").selectOption("application");
  await dialog.getByLabel("会议纪要官方入口").fill(`${official}/minutes`);
  await dialog.getByLabel("研究问题（每行一项）").fill("怎样建立可复核的跨学科研究证据链？\n如何记录仍待验证的分歧？");
  await dialog.getByLabel("参与者条件").fill("面向相关研究方向师生；申请时提交研究兴趣，参加前完成指定预读。");
  await dialog.getByLabel(/研讨贡献者/).fill("陈老师 | 高校研究院 | chair\n李老师 | 高校研究院 | presenter\n王老师 | 高校图书馆 | discussant\n周老师 | 高校研究院 | rapporteur");
  await dialog.getByLabel(/预读材料（每行：标题.*on_request/).fill(`研究数据治理公开指南 | 高校研究院 | ${official}/reading/data | open\n研讨案例材料 | 高校研究院 | ${official}/reading/case | registered`);
  await dialog.getByLabel(/研讨议程/).fill("问题界定 | framing | 陈老师 | 2033-09-01T09:00:00+08:00 | 20\n专题报告 | presentation | 李老师 | 2033-09-01T09:20:00+08:00 | 40\n学术评议 | commentary | 王老师 | 2033-09-01T10:00:00+08:00 | 30\n集中讨论 | discussion | 全体与会者 | 2033-09-01T10:30:00+08:00 | 60\n总结与后续 | synthesis | 周老师 | 2033-09-01T11:30:00+08:00 | 30");
  await dialog.getByLabel("讨论规则（每行一项）").fill("发言须回应研究问题并说明证据来源\n引用他人未公开发言前须取得授权");
  await dialog.getByLabel("记录与公开政策").fill("仅形成经参与者复核的文字纪要；不录音；公开摘要须由主办方和被引述者确认。");
  await dialog.getByLabel("会议纪要摘要").fill("主办方核准的自制纪要摘要：形成一项方法共识，并保留一个开放问题。");
  await dialog.getByLabel(/共识与待办/).fill("consensus | 研究判断须绑定可回溯证据。\nopen_question | 跨机构证据保存期限仍待比较。\nfollow_up | 补充开放数据许可比较。 | 王老师");
  await dialog.getByLabel("权利与访问说明").fill("平台仅展示研讨会元数据与官方入口；预读材料、发言和纪要按来源许可与参与者授权访问。");

  const createResponse = admin.waitForResponse((item) => item.url().includes("events.create"));
  await dialog.getByRole("button", { name: "保存并发布" }).click();
  expect((await createResponse).status()).toBe(200);
  const row = admin.locator(".admin-event-table tr", { hasText: marker });
  await expect(row).toBeVisible();

  const publicPage = await context.newPage();
  await publicPage.goto("/events?subject=交叉学科&type=学术研讨会");
  await publicPage.locator(".event-list article", { hasText: marker }).getByRole("link", { name: "查看详情" }).click();
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();
  await expect(publicPage.getByText("怎样建立可复核的跨学科研究证据链？", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("李老师", { exact: true })).toBeVisible();
  await expect(publicPage.getByText(/集中讨论 · 集中讨论/)).toBeVisible();
  await expect(publicPage.getByText("发言须回应研究问题并说明证据来源", { exact: true })).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "研究数据治理公开指南" })).toHaveAttribute("href", `${official}/reading/data`);
  await expect(publicPage.getByRole("link", { name: "查看官方会议纪要" })).toHaveAttribute("href", `${official}/minutes`);
  await expect(publicPage.getByText("研究判断须绑定可回溯证据。", { exact: false })).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "查看官方来源" })).toHaveAttribute("href", `${official}/notice`);

  await row.getByRole("button", { name: "归档" }).click();
  const archiveResponse = admin.waitForResponse((item) => item.url().includes("events.remove"));
  await admin.getByRole("alertdialog", { name: "归档活动" }).getByRole("button", { name: "归档" }).click();
  expect((await archiveResponse).status()).toBe(200);
  await publicPage.reload();
  await expect(publicPage.getByText("活动不存在", { exact: true })).toBeVisible();

  const restoreResponse = admin.waitForResponse((item) => item.url().includes("events.update"));
  await row.getByRole("button", { name: "恢复发布" }).click();
  expect((await restoreResponse).status()).toBe(200);
  await publicPage.reload();
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();

  // 本用例只允许本机隔离环境；结束前再次归档，避免给开发浏览列表留下公开内容。
  await row.getByRole("button", { name: "归档" }).click();
  const cleanupResponse = admin.waitForResponse((item) => item.url().includes("events.remove"));
  await admin.getByRole("alertdialog", { name: "归档活动" }).getByRole("button", { name: "归档" }).click();
  expect((await cleanupResponse).status()).toBe(200);
  await context.close();
});
