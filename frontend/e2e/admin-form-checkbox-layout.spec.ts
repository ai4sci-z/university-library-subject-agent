import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const stylesheetUrl = new URL("../src/styles/static-prototype.css", import.meta.url);
const responsiveDialogStylesheetUrl = new URL("../src/styles/responsive-form-dialog.css", import.meta.url);
const responsiveDialogSourceUrl = new URL("../src/components/common/ResponsiveFormDialog.tsx", import.meta.url);
const resourcesSourceUrl = new URL("../src/pages/admin/AdminResources.tsx", import.meta.url);
const adminExpertsSourceUrl = new URL("../src/pages/admin/AdminExperts.tsx", import.meta.url);
const frontierSourceUrl = new URL("../src/pages/admin/AdminFrontier.tsx", import.meta.url);
const consultationsSourceUrl = new URL("../src/pages/admin/AdminConsultations.tsx", import.meta.url);
const feedbackSourceUrl = new URL("../src/pages/admin/AdminFeedback.tsx", import.meta.url);
const journalReviewsSourceUrl = new URL("../src/pages/admin/AdminJournalReviews.tsx", import.meta.url);
const rolesSourceUrl = new URL("../src/pages/admin/AdminRoles.tsx", import.meta.url);
const expertsSourceUrl = new URL("../src/pages/Experts.tsx", import.meta.url);

test("管理端网格内的复选框与文字保持同一行且不会被输入框规则拉满", async ({ page }) => {
  const css = await readFile(stylesheetUrl, "utf8");
  await page.setContent(`
    <style>${css}</style>
    <form class="admin-form-preview">
      <div class="form-grid">
        <label>普通字段<input value="fixture"></label>
        <label class="form-check"><input type="checkbox">设为精选推荐</label>
        <label class="checkbox-label"><input type="checkbox">标记为已认证</label>
      </div>
    </form>
  `);

  for (const text of ["设为精选推荐", "标记为已认证"]) {
    const label = page.getByText(text, { exact: true });
    const checkbox = label.getByRole("checkbox");
    await expect(label).toHaveCSS("flex-direction", "row");
    await expect(label).toHaveCSS("align-items", "center");
    const geometry = await label.evaluate((element) => {
      const input = element.querySelector("input")!;
      const labelRect = element.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      return {
        inputWidth: inputRect.width,
        inputCenter: inputRect.top + inputRect.height / 2,
        labelCenter: labelRect.top + labelRect.height / 2
      };
    });
    expect(geometry.inputWidth).toBeGreaterThanOrEqual(16);
    expect(geometry.inputWidth).toBeLessThanOrEqual(20);
    expect(Math.abs(geometry.inputCenter - geometry.labelCenter)).toBeLessThanOrEqual(1);
    await label.click();
    await expect(checkbox).toBeChecked();
  }
});

test("资源与专家弹层使用双列字段栅格，布尔选项独立成组", async ({ page }) => {
  for (const sourceUrl of [resourcesSourceUrl, adminExpertsSourceUrl]) {
    const source = await readFile(sourceUrl, "utf8");
    expect(source).toContain("ResponsiveFormDialog");
    expect(source).not.toContain("admin-modal-backdrop");
    expect(source).toContain('className="form-grid"');
  }
  const dialogSource = await readFile(responsiveDialogSourceUrl, "utf8");
  expect(dialogSource).toContain("Dialog.Content");
  expect(dialogSource).toContain('aria-modal="true"');

  const css = await readFile(stylesheetUrl, "utf8");
  await page.setViewportSize({ width: 900, height: 720 });
  await page.setContent(`
    <style>${css}</style>
    <div class="admin-modal" style="width:720px">
      <form class="admin-form-preview">
        <div class="form-grid">
          <label>姓名<input value="测试专家"></label>
          <label>职称<input value="教授"></label>
          <label>学科<select><option>管理学</option></select></label>
          <label>机构<input value="测试大学"></label>
          <label class="checkbox-label"><input type="checkbox">标记为已认证</label>
        </div>
      </form>
    </div>
  `);
  const fields = page.locator(".form-grid>label:not(.checkbox-label)");
  const checkbox = page.locator(".checkbox-label");
  const fieldBoxes = await fields.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect()));
  const checkboxBox = await checkbox.boundingBox();
  expect(checkboxBox).not.toBeNull();
  expect(Math.abs(fieldBoxes[0].width - fieldBoxes[1].width)).toBeLessThanOrEqual(1);
  expect(checkboxBox!.y).toBeGreaterThan(fieldBoxes.at(-1)!.bottom);
  expect(checkboxBox!.width).toBeGreaterThanOrEqual(fieldBoxes[0].width * 2);
});

test("管理端同一网格行的长短字段标题不会把输入框顶边推成锯齿", async ({ page }) => {
  const css = await readFile(stylesheetUrl, "utf8");
  await page.setViewportSize({ width: 1920, height: 900 });
  await page.setContent(`
    <style>${css}</style>
    <form class="admin-form-preview admin-llm-form" style="width:1600px">
      <div class="form-grid">
        <label><span class="form-field-label">服务商（预留配置，当前版本未生效）</span><select><option>服务商</option></select></label>
        <label><span class="form-field-label">模型名称</span><input value="model"></label>
        <label><span class="form-field-label">接口地址</span><input value="https://example.invalid"></label>
        <label><span class="form-field-label">知识库召回数量</span><input value="8"></label>
        <label><span class="form-field-label">引用策略（预留配置，当前版本未生效）</span><select><option>引用</option></select></label>
        <label><span class="form-field-label">敏感内容检查（预留配置，当前版本未生效）</span><select><option>启用</option></select></label>
        <label><span class="form-field-label">回答温度</span><input value="0.3"></label>
        <label><span class="form-field-label">最大输出长度</span><input value="1200"></label>
      </div>
    </form>
  `);
  const controls = page.locator(".form-grid > label > :is(input,select)");
  const tops = await controls.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().top));
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
});

test("管理端新增和编辑表单必须使用统一弹层，公开专家页不提供自助入驻", async () => {
  const source = await readFile(frontierSourceUrl, "utf8");
  expect(source).toContain("ResponsiveFormDialog");
  expect(source).not.toContain("admin-modal-backdrop");
  expect(source).not.toContain("admin-modal-close");

  const expertsSource = await readFile(expertsSourceUrl, "utf8");
  expect(expertsSource).not.toContain("申请专家入驻");
  expect(expertsSource).not.toContain("expertApplications.submit");
  expect(expertsSource).not.toContain('role="dialog"');
});

test("用户投稿评价数量徽标容纳多位真实总数，不把数字挤出圆角底色", async ({ page }) => {
  const css = await readFile(stylesheetUrl, "utf8");
  await page.setContent(`
    <style>${css}</style>
    <nav class="admin-management-tabs">
      <a class="active">▰ 用户投稿评价 <em>1314</em></a>
    </nav>
  `);
  const badge = page.locator(".admin-management-tabs em");
  const geometry = await badge.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      width: rect.width,
      height: rect.height,
      clientWidth: (element as HTMLElement).clientWidth,
      scrollWidth: (element as HTMLElement).scrollWidth,
      textWidth: (() => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().width;
      })()
    };
  });
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
  expect(geometry.width).toBeGreaterThan(geometry.height);
  expect(geometry.width - geometry.textWidth).toBeGreaterThanOrEqual(12);
});

test("回复与驳回弹层使用统一的整宽编辑区和右对齐操作区", async ({ page }) => {
  const css = await readFile(stylesheetUrl, "utf8");
  const dialogCss = await readFile(responsiveDialogStylesheetUrl, "utf8");
  await page.setViewportSize({ width: 920, height: 720 });
  await page.setContent(`
    <style>${css}\n${dialogCss}</style>
    <div class="responsive-form-dialog" style="width:720px">
      <form class="responsive-form-dialog__frame admin-form-preview">
        <div class="responsive-form-dialog__body">
          <div class="admin-modal-form">
            <label>回复内容<textarea rows="5" placeholder="请输入完整、明确的回复"></textarea></label>
          </div>
        </div>
        <div class="responsive-form-dialog__actions"><button type="button">取消</button><button type="submit">提交回复</button></div>
      </form>
    </div>
  `);
  const frame = page.locator(".responsive-form-dialog__frame");
  const editor = frame.locator(".admin-modal-form");
  const label = editor.locator("label");
  const textarea = label.locator("textarea");
  const actions = frame.locator(".responsive-form-dialog__actions");
  await expect(frame).toHaveCSS("display", "flex");
  await expect(label).toHaveCSS("flex-direction", "column");
  await expect(actions).toHaveCSS("justify-content", "flex-end");
  const widths = await Promise.all([
    label.evaluate((element) => element.getBoundingClientRect().width),
    textarea.evaluate((element) => element.getBoundingClientRect().width)
  ]);
  expect(widths[1]).toBeGreaterThanOrEqual(widths[0] - 2);
  expect(await textarea.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(140);

  for (const url of [consultationsSourceUrl, feedbackSourceUrl, journalReviewsSourceUrl]) {
    const source = await readFile(url, "utf8");
    expect(source).toContain("ResponsiveFormDialog");
    expect(source).toContain('className="admin-modal-form"');
  }
});

test("角色说明使用等宽卡片和产品文案，不向管理员暴露内部 procedure 名", async ({ page }) => {
  const source = await readFile(rolesSourceUrl, "utf8");
  expect(source).toContain("admin-role-grid");
  expect(source).toContain("admin-role-card");
  expect(source).not.toContain("consultations.listAssigned");
  expect(source).not.toContain("experts.myProfile");

  const css = await readFile(stylesheetUrl, "utf8");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.setContent(`
    <style>${css}</style>
    <div class="admin-role-grid">
      <article class="admin-role-card"><header><span>普通用户</span><em>USER</em></header><p>使用前台服务与个人中心</p><ul><li>浏览与检索学术资源</li></ul></article>
      <article class="admin-role-card"><header><span>专家学者</span><em>EXPERT</em></header><p>使用专家工作台</p><ul><li>回复分配给自己的咨询</li></ul></article>
      <article class="admin-role-card"><header><span>管理员</span><em>ADMIN</em></header><p>使用内容与用户管理后台</p><ul><li>审核与管理平台内容</li></ul></article>
    </div>
  `);
  const cards = page.locator(".admin-role-card");
  await expect(cards).toHaveCount(3);
  const widths = await cards.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().width));
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
  const tops = await cards.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().top));
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
});

test("专家影响力指标为三位数预留呼吸空间且文字不贴边", async ({ page }) => {
  const source = await readFile(expertsSourceUrl, "utf8");
  expect(source).toContain("expert-influence");
  const css = await readFile(stylesheetUrl, "utf8");
  await page.setContent(`
    <style>${css}</style>
    <div class="expert-top" style="width:360px">
      <div class="expert-photo">家</div><div><h3>测试专家</h3><p>教授</p></div>
      <strong class="expert-influence"><span>100</span><small>影响力</small></strong>
    </div>
  `);
  const metric = page.locator(".expert-influence");
  const geometry = await metric.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element.querySelector("span")!);
    const number = range.getBoundingClientRect();
    return { width: rect.width, height: rect.height, horizontalPadding: rect.width - number.width };
  });
  expect(geometry.width).toBeGreaterThanOrEqual(58);
  expect(geometry.width).toBeGreaterThan(geometry.height);
  expect(geometry.horizontalPadding).toBeGreaterThanOrEqual(20);
});
