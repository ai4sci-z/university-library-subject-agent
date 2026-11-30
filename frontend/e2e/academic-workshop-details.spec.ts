import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";
import { requireLocalMutatingTarget } from "./helpers/mutating-target";

requireLocalMutatingTarget(process.env.E2E_BASE_URL, "工作坊纵向闭环 E2E");

test("工作坊由管理端完整维护到公开详情并可归档恢复", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  const marker = `e2e-工作坊-${Date.now()}`;
  const official = `https://workshop.example.edu/${Date.now()}`;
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
  await dialog.getByLabel("类型").selectOption({ label: "工作坊" });
  await dialog.getByLabel("开始时间（北京时间）", { exact: true }).fill("2033-10-01T09:00:00");
  await dialog.getByLabel("结束时间（北京时间，可选）", { exact: true }).fill("2033-10-01T17:00:00");
  await dialog.getByLabel("报名截止时间（北京时间）", { exact: true }).fill("2033-09-28T23:59:00");
  await dialog.getByLabel("地点").fill("高校图书馆数字研习室");
  await dialog.getByLabel("活动容量").fill("40");
  await dialog.getByLabel("主办方").fill("高校图书馆");
  await dialog.getByLabel("承办 / 协办机构").fill("高校数据科学中心");
  await dialog.getByLabel("活动官网").fill(official);
  await dialog.getByLabel("官方通知").fill(`${official}/notice`);
  await dialog.getByLabel("报名入口").fill(`${official}/apply`);
  await dialog.getByLabel("材料入口").fill(`${official}/materials`);
  await dialog.getByLabel("费用说明").fill("免费");
  await dialog.getByLabel("联系渠道").fill("workshop@example.edu");
  await dialog.getByLabel("活动介绍").fill("自制工作坊验收内容，仅链接主办方自制材料。");
  await dialog.getByLabel("参与方式", { exact: true }).fill("报名审核通过后参加，须按清单完成课前准备。");
  await dialog.getByLabel("活动日程（每行一项）").fill("环境核验与示范\n分组动手实践\n成果互评与复盘");
  await dialog.getByLabel("嘉宾 / 评委 / 主讲人（每行一项）").fill("李老师 · 高校图书馆 · 讲师\n王老师 · 数据科学中心 · 助教");
  await dialog.getByLabel("信息来源").fill("高校图书馆工作坊官网");
  await dialog.getByLabel("来源链接").fill(`${official}/notice`);
  await dialog.getByLabel("适合程度").selectOption("beginner");
  await dialog.getByLabel("成果官方入口").fill(`${official}/outcomes`);
  await dialog.getByLabel("学习目标（每行一项）").fill("能够完成一份带处理日志的数据清洗结果\n能够说明分析环境与成果复现步骤");
  await dialog.getByLabel("先修要求").fill("无编程先修要求；参加前须完成浏览器和机构账号核验。");
  await dialog.getByLabel(/讲师与助教/).fill("李老师 | 高校图书馆 | instructor | 研究数据治理与可复现分析\n王老师 | 数据科学中心 | helper | Python 环境与现场排障");
  await dialog.getByLabel(/设备与软件准备/).fill(`JupyterLab | software | required | windows；macos；linux | ${official}/setup/jupyter | 课前完成启动测试\n开放练习数据 | dataset | provided | web | ${official}/dataset | 现场发放`);
  await dialog.getByLabel(/动手任务/).fill("清洗开放数据集 | guided | 40 | 带处理日志的 CSV 文件\n复现并互评分析 | pair | 50 | 可运行脚本与同伴复核记录");
  await dialog.getByLabel(/材料包/).fill(`课前安装指南 | setup | ${official}/materials/setup | open\n练习代码 | code | ${official}/materials/code | registered`);
  await dialog.getByLabel("学员预期成果（每行一项）").fill("一份带处理日志的数据文件\n一份可运行脚本与环境说明");
  await dialog.getByLabel("实际成果摘要").fill("主办方核准的自制成果摘要：完成两组可复核练习成果。");
  await dialog.getByLabel("权利与访问说明").fill("平台仅展示工作坊元数据和官方材料入口；代码、数据及课件按来源许可访问。");

  const createResponse = admin.waitForResponse((item) => item.url().includes("events.create"));
  await dialog.getByRole("button", { name: "保存并发布" }).click();
  expect((await createResponse).status()).toBe(200);
  const row = admin.locator(".admin-event-table tr", { hasText: marker });
  await expect(row).toBeVisible();

  const publicPage = await context.newPage();
  await publicPage.goto("/events?subject=交叉学科&type=工作坊");
  await publicPage.locator(".event-list article", { hasText: marker }).getByRole("link", { name: "查看详情" }).click();
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();
  await expect(publicPage.getByText("能够完成一份带处理日志的数据清洗结果", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("研究数据治理与可复现分析", { exact: false })).toBeVisible();
  await expect(publicPage.getByText("带处理日志的 CSV 文件", { exact: false })).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "课前安装指南" })).toHaveAttribute("href", `${official}/materials/setup`);
  await expect(publicPage.getByRole("link", { name: "配置说明" }).first()).toHaveAttribute("href", `${official}/setup/jupyter`);
  await expect(publicPage.getByRole("link", { name: "查看官方成果" })).toHaveAttribute("href", `${official}/outcomes`);
  await expect(publicPage.getByRole("link", { name: "查看官方来源" })).toHaveAttribute("href", `${official}/notice`);
  await publicPage.setViewportSize({ width: 390, height: 844 });
  await expect(publicPage.locator("body")).toHaveJSProperty("scrollWidth", 390);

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

  await row.getByRole("button", { name: "归档" }).click();
  const cleanupResponse = admin.waitForResponse((item) => item.url().includes("events.remove"));
  await admin.getByRole("alertdialog", { name: "归档活动" }).getByRole("button", { name: "归档" }).click();
  expect((await cleanupResponse).status()).toBe(200);
  await context.close();
});
