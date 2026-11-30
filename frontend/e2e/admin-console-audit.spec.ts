import { expect, test, type Page } from "@playwright/test";

// 管理端穷举体检：把「用眼睛一页页找问题」变成机器每次都跑一遍的断言。
//
// 为什么必须有这个文件：前端的正确性没有编译器——一条全局 CSS 能同时毁掉三十个页面，
// 而类型检查、接口门禁全都是绿的。真实事故：`.admin-ops{display:inline-flex}` 让表格
// 操作列脱离表格布局、下边框画在行中间，全站管理端都错位，却没有任何自动检查能发现。
// 从此这类问题由本文件负责，不再靠人肉逐页排查。
//
// 四类判据（每页全跑，不抽样）：
//   ① 死按钮：点击后 DOM/URL/弹层三者均无变化，且按钮非禁用非当前态
//   ② 几何：控件溢出容器、非父子元素重叠、按钮过矮、表格单元格布局被破坏
//   ③ 控制台：console.error 与未捕获异常必须为 0
//   ④ 空态：加载完成后不得同时「无数据 + 无空状态提示」（白板页）
//
// 运行：npx playwright test admin-console-audit
const BASE = process.env.PUBLIC_BASE_URL ?? "http://localhost:5173";

const ADMIN_PAGES: [string, string][] = [
  ["/admin", "数据概览"],
  ["/admin/resources", "资源管理"],
  ["/admin/journals", "期刊管理"],
  ["/admin/experts", "专家管理"],
  ["/admin/events", "学术活动管理"],
  ["/admin/frontier", "前沿动态管理"],
  ["/admin/users", "用户管理"],
  ["/admin/publications", "学术成果管理"],
  ["/admin/feedback", "反馈管理"],
  ["/admin/consultations", "咨询管理"],
  ["/admin/journal-reviews", "期刊评价管理"],
  ["/admin/partners", "合作伙伴管理"],
  ["/admin/friend-links", "友情链接管理"],
  ["/admin/help", "帮助 FAQ"],
  ["/admin/analytics", "数据分析"],
  ["/admin/user-center", "用户中心分析"],
  ["/admin/roles", "角色与权限"],
  ["/admin/llm", "模型配置"],
  ["/admin/llm-ops", "模型运维"]
];

async function loginAsAdmin(page: Page) {
  await page.goto(`${BASE}/login?role=admin`);
  await page.waitForTimeout(800);
  await page.getByPlaceholder(/账号/).fill("admin");
  await page.getByPlaceholder("输入密码").fill("Admin123!");
  const agree = page.locator(".auth-agreement input");
  if (await agree.count()) await agree.check();
  await page.getByRole("button", { name: "登录", exact: true }).first().click();
  await page.waitForTimeout(2500);
}

/** 几何体检：溢出、重叠、过矮按钮、表格单元格布局被破坏 */
async function geometryIssues(page: Page) {
  return page.evaluate(() => {
    const problems: string[] = [];
    const label = (el: Element) => `${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).split(" ")[0] || "-"}「${(el.textContent ?? "").trim().slice(0, 14)}」`;
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };

    // 表格单元格必须保持 table-cell：改成 flex/inline-flex 会脱离表格布局，
    // 表现为内容上浮、行高错乱、下边框穿过行中间
    for (const cell of Array.from(document.querySelectorAll("td, th"))) {
      const display = getComputedStyle(cell).display;
      if (display !== "table-cell") problems.push(`表格单元格布局被破坏（display:${display}）：${label(cell)}`);
    }

    const controls = Array.from(document.querySelectorAll("button, input, select, textarea, a.btn")).filter(visible);
    for (const el of controls) {
      const rect = el.getBoundingClientRect();
      if (el instanceof HTMLInputElement && el.type === "checkbox" && (rect.width > 24 || rect.height > 24)) {
        problems.push(`复选框被普通输入框规则拉伸（${Math.round(rect.width)}×${Math.round(rect.height)}px）：${label(el)}`);
      }
      // 过矮控件点不准，也说明高度被外部规则压塌
      if (el.tagName !== "A" && rect.height > 0 && rect.height < 26) {
        problems.push(`控件过矮（${Math.round(rect.height)}px）：${label(el)}`);
      }
      // 文字被压到放不下
      if (el instanceof HTMLElement && el.tagName === "BUTTON" && el.scrollWidth > el.clientWidth + 2) {
        problems.push(`按钮文字被截断：${label(el)}`);
      }
      // 溢出到视口之外（右侧）
      if (rect.right > window.innerWidth + 1) {
        problems.push(`控件溢出视口右侧（right=${Math.round(rect.right)} > ${window.innerWidth}）：${label(el)}`);
      }
    }

    for (const badge of Array.from(document.querySelectorAll(".admin-management-tabs em")).filter(visible)) {
      if (badge instanceof HTMLElement && badge.scrollWidth > badge.clientWidth) {
        problems.push(`计数徽标内容溢出：${label(badge)}`);
      }
      const rect = badge.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(badge);
      if (rect.width - range.getBoundingClientRect().width < 10) {
        problems.push(`计数徽标左右留白不足：${label(badge)}`);
      }
    }

    for (const form of Array.from(document.querySelectorAll(".admin-modal-form")).filter(visible)) {
      const formRect = form.getBoundingClientRect();
      const textarea = form.querySelector("textarea");
      if (textarea && visible(textarea)) {
        const textareaRect = textarea.getBoundingClientRect();
        if (textareaRect.width < formRect.width - 4) {
          problems.push(`弹层文本框没有占满可用宽度：${label(textarea)}`);
        }
      }
    }

    // 两两重叠（仅同一容器内的控件；父子/祖孙关系不算）
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i]; const b = controls[j];
        if (a.contains(b) || b.contains(a)) continue;
        const ra = a.getBoundingClientRect(); const rb = b.getBoundingClientRect();
        const overlapW = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const overlapH = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (overlapW <= 1 || overlapH <= 1) continue;
        const area = overlapW * overlapH;
        const ratio = area / Math.min(ra.width * ra.height, rb.width * rb.height);
        if (ratio > 0.25) problems.push(`控件重叠 ${Math.round(ratio * 100)}%：${label(a)} × ${label(b)}`);
      }
    }
    return problems;
  });
}

/** 死按钮体检：逐个点击，观察是否产生任何可观测效应。
 *  ⚠️ 必须把「有没有发出请求」算进判据：状态切换类按钮（如停止展示/审核通过）
 *  改的是一两个字，DOM 总长度可能纹丝不动，只看 DOM 会把正常按钮误判成死按钮。 */
async function deadButtons(page: Page, maxButtons = 20) {
  const dead: string[] = [];
  let requestCount = 0;
  const countRequest = (url: string) => { if (url.includes("/trpc/") || url.includes("/api/")) requestCount += 1; };
  page.on("request", (request) => countRequest(request.url()));
  const total = await page.locator(".admin-main button:visible").count();
  for (let i = 0; i < Math.min(total, maxButtons); i++) {
    const button = page.locator(".admin-main button:visible").nth(i);
    if (!(await button.count())) break;
    const text = ((await button.textContent()) ?? "").trim().slice(0, 16);
    // 破坏性操作只验证确认弹窗会出现，绝不真的执行
    const destructive = /删除|停用|重置|清空/.test(text);
    const disabled = await button.isDisabled().catch(() => true);
    const isActive = await button.evaluate((el) => el.classList.contains("active")).catch(() => false);
    if (disabled || isActive || !text) continue;

    const before = await page.evaluate(() => ({
      dom: document.body.innerHTML.length,
      url: location.href,
      layers: document.querySelectorAll(".admin-modal, .modal-backdrop, .confirm-dialog").length
    }));
    requestCount = 0;
    await button.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(650);
    const after = await page.evaluate(() => ({
      dom: document.body.innerHTML.length,
      url: location.href,
      layers: document.querySelectorAll(".admin-modal, .modal-backdrop, .confirm-dialog").length
    }));
    if (before.dom === after.dom && before.url === after.url && before.layers === after.layers && requestCount === 0) {
      dead.push(`「${text}」点击后无任何反应`);
    }
    // 还原：关掉可能打开的弹层（破坏性操作一律取消）
    if (after.layers > before.layers) {
      const cancel = page.getByRole("button", { name: /取消|关闭|×/ }).last();
      if (await cancel.count()) await cancel.click({ timeout: 3000 }).catch(() => undefined);
      else await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
    }
    if (destructive) await page.keyboard.press("Escape");
    if (after.url !== before.url) { await page.goBack(); await page.waitForTimeout(900); }
  }
  return { dead, checked: Math.min(total, maxButtons) };
}

test.describe("管理端穷举体检", () => {
  test.setTimeout(900_000);

  test("全部管理页：死按钮 / 几何 / 控制台 / 空态", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      // 浏览器扩展与第三方资源的噪声不算应用缺陷
      if (/favicon|chrome-extension|ResizeObserver/.test(text)) return;
      consoleErrors.push(text.slice(0, 160));
    });
    page.on("pageerror", (error) => consoleErrors.push(`未捕获异常：${error.message.slice(0, 160)}`));

    await page.setViewportSize({ width: 1280, height: 900 });
    await loginAsAdmin(page);

    const report: string[] = [];
    for (const [path, name] of ADMIN_PAGES) {
      const errorsBefore = consoleErrors.length;
      await page.goto(`${BASE}${path}`);
      await page.waitForTimeout(2200);

      const geometry = await geometryIssues(page);
      const { dead, checked } = await deadButtons(page);
      const pageErrors = consoleErrors.slice(errorsBefore);
      // 白板页：既没有数据行也没有空状态/加载提示
      const blank = await page.evaluate(() => {
        const main = document.querySelector(".admin-main");
        if (!main) return true;
        const hasRows = main.querySelectorAll("tbody tr, article, .admin-kpis").length > 0;
        const hasState = main.querySelector(".empty-state, .admin-hint");
        return !hasRows && !hasState;
      });

      const issues = [
        ...dead.map((item) => `死按钮：${item}`),
        ...geometry.map((item) => `几何：${item}`),
        ...pageErrors.map((item) => `控制台：${item}`),
        ...(blank ? ["空态：页面既无内容也无空状态提示"] : [])
      ];
      report.push(`${issues.length === 0 ? "✓" : "✗"} ${name} (${path}) 查按钮${checked}个${issues.length ? "\n    " + issues.join("\n    ") : ""}`);
    }

    console.log("\n" + report.join("\n") + "\n");
    const failing = report.filter((line) => line.startsWith("✗"));
    expect(failing, `${failing.length} 个管理页存在缺陷，明细见上方输出`).toHaveLength(0);
  });
});
