import { expect, test, type Page } from "@playwright/test";

// ============================================================================
// 移动端自动化回归套件（长期保留，不是一次性诊断脚本）
// ============================================================================
//
// ▍这个文件为什么存在
//
// 移动端的正确性没有编译器可以依赖。TypeScript 能保证类型、ESLint 能保证写法、
// 接口测试能保证数据，但"按钮在 360px 宽的屏幕上被挤出屏幕外""两个控件叠在一起
// 点不中""热区只有 24px 手指按不准"——这些全都编译通过、门禁全绿、单元测试全过。
// 唯一能发现它们的方式，历史上是人拿手机一页一页翻，而这既不可重复也不可回归：
// 今天翻好了，明天改一条全局 CSS，三十个页面同时坏掉，没有任何自动检查会报警。
//
// 本套件把"用眼睛在窄屏上逐页找错位"变成机器每次都能跑一遍的断言。它不追求
// 审美判断（那仍然需要人），只负责机器能客观测量的五类硬伤：
//
//   ① 页面级横向滚动条        —— documentElement.scrollWidth > 视口宽
//   ② 控件溢出视口             —— 元素起点在屏内、终点在屏外
//   ③ 控件相互重叠 > 25%       —— 非父子关系的可交互元素互相压盖
//   ④ 可点击热区 < 40×40       —— 手指点不准（含白名单豁免机制）
//   ⑤ console.error ≠ 0        —— 窄屏下才触发的运行时报错
//
// ▍怎么运行
//
//   前提：开发环境已启动（前端 5173 + 后端 8787 + MySQL）
//   命令：npm run test:mobile          （在仓库根目录）
//   或：  npx playwright test mobile-audit --workers=1   （在 frontend 目录）
//
//   单次运行约 3 分钟。必须 workers=1 串行执行：本项目实现了"单设备登录"
//   （新登录踢掉旧设备），并发登录同一账号会互相顶下线，导致测试假失败。
//
// ▍失败了该怎么读报告
//
//   每条问题的格式是固定的四段，照着就能定位：
//
//     [390w] /admin/resources · 控件溢出视口右侧 · button.admin-ops「批量导入」
//            @ main>div:nth-of-type(2)>button:nth-of-type(3) · right=438 > 390
//      └视口   └路由            └问题类型          └元素标识与文本
//                                                    └CSS 定位路径  └实测数值
//
//   复现步骤：把浏览器窗口调到报告里的视口宽度，打开那条路由，用 CSS 路径
//   在 DevTools 里选中元素，对照"实测数值"看是哪条样式规则造成的。
//   报告末尾按"路由 × 视口"给出通过/失败矩阵，可以判断是全局问题还是单页问题。
//
// ▍白名单（豁免机制）
//
//   只有热区检查支持豁免，见下方 TAP_TARGET_ALLOWLIST。装饰性元素、由更大的
//   父级热区代理点击的图标、以及被设计规范明确定为小尺寸的控件可以加进去，
//   但每一条都必须写明理由。溢出/重叠/横向滚动/控制台错误一律不设豁免——
//   那些没有"设计如此"的情况。
//
// ▍为什么用 isMobile:false + hasTouch:true（不要改回 isMobile:true）
//
//   实测（注入一个 600px 宽的绝对定位按钮到首页，视口 390）：
//     isMobile:true  → window.innerWidth 从 390 变成 800，scrollWidth 也是 800，
//                      "scrollWidth > innerWidth" 恒不成立 → 横向溢出永远测不出来
//     isMobile:false → window.innerWidth 保持 390，scrollWidth 800 → 正确报警
//   Chrome 的移动端模拟会在内容溢出时撑开布局视口，把本套件最重要的一条检查变成瞎子。
//   因此这里关掉 isMobile、单独打开 hasTouch（保留 pointer:coarse 之类的触摸媒体查询）。
//   页面宽度由 viewport 硬锁，媒体查询断点行为与真机一致。
//   另外几何检查一律以 documentElement.clientWidth 为基准宽度，双保险。
// ============================================================================

const BASE = process.env.PUBLIC_BASE_URL ?? "http://127.0.0.1:5173";
const TEST_PASSWORD = process.env.PUBLIC_ACCOUNT_PASSWORD ?? "121212";
const TEST_USER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "121212";
const TEST_ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "121212admin";
const TEST_EXPERT_USERNAME = process.env.PUBLIC_EXPERT_USERNAME ?? "121212expert";

/** 五档关键宽度：覆盖 WCAG 320px 下限、主流手机、宽屏手机与平板断点 */
const VIEWPORTS = [
  { width: 320, height: 720, label: "320w" },
  { width: 360, height: 800, label: "360w" },
  { width: 390, height: 844, label: "390w" },
  { width: 412, height: 915, label: "412w" },
  { width: 768, height: 1024, label: "768w" }
] as const;

/** 游客可直达的公开页面（未登录状态） */
const GUEST_ROUTES: [string, string][] = [
  ["/", "首页"],
  ["/resources", "资源导航"],
  ["/journals", "期刊导航"],
  ["/events", "学术活动"],
  ["/frontier", "前沿动态"],
  ["/experts", "专家团队"],
  ["/graph", "知识图谱"],
  ["/help", "帮助中心"],
  ["/login", "登录页"],
  ["/register", "注册页"],
  ["/terms", "用户协议"]
];

/** 普通用户登录后的页面 */
const USER_ROUTES: [string, string][] = [
  ["/", "首页(已登录)"],
  ["/chat", "智能问答"],
  ["/profile", "个人中心"]
];

/** 管理端抽查 3 页：概览(KPI 卡)、列表(表格)、分析(图表)，覆盖三类典型布局 */
const ADMIN_ROUTES: [string, string][] = [
  ["/admin", "管理端概览"],
  ["/admin/resources", "管理端资源列表"],
  ["/admin/analytics", "管理端数据分析"]
];

/** 专家端抽查 3 页 */
const EXPERT_ROUTES: [string, string][] = [
  ["/expert", "专家台概览"],
  ["/expert/consultations", "专家台咨询"],
  ["/expert/profile", "专家台资料"]
];

/**
 * 热区检查白名单。命中任一选择器的元素跳过 40×40 检查。
 * 加条目必须写理由——白名单是给"设计上确实该小"的元素用的，不是给"暂时懒得修"用的。
 */
const TAP_TARGET_ALLOWLIST: { selector: string; reason: string }[] = [
  { selector: 'input[type="checkbox"]', reason: "原生复选框由包裹它的 label 提供实际热区" },
  { selector: 'input[type="radio"]', reason: "同上，热区在 label 上" },
  { selector: "[data-audit-tap-exempt]", reason: "组件自行标注的豁免出口（需在组件里写明原因）" },
  { selector: ".markdown-body a", reason: "正文内联链接属于阅读流，放大会破坏行距" },
  { selector: "footer a", reason: "页脚备案/版权类次要链接，非主要操作路径" }
];

/** 控制台噪声过滤：浏览器扩展、favicon、ResizeObserver 循环警告不属于应用缺陷 */
const CONSOLE_NOISE = /favicon|chrome-extension|ResizeObserver loop|Download the React DevTools/i;

const MIN_TAP = 40;
const MAX_OVERLAP_RATIO = 0.25;

type Problem = {
  route: string;
  name: string;
  kind: string;
  detail: string;
};

/** 在浏览器里跑的几何体检。返回纯字符串问题列表，全部自带实测数值。 */
async function geometryProblems(page: Page, allowlist: string[]) {
  return page.evaluate(
    ({ allow, MIN_TAP, MAX_OVERLAP_RATIO }) => {
      const out: { kind: string; detail: string }[] = [];
      // 基准宽度用 clientWidth：内容溢出时它不会像 innerWidth 那样被撑开（见文件头说明）
      const vw = document.documentElement.clientWidth;

      /** 生成可在 DevTools 里直接用的 CSS 路径 */
      const cssPath = (el: Element) => {
        const parts: string[] = [];
        let node: Element | null = el;
        let depth = 0;
        while (node && node.nodeType === 1 && depth < 5 && node.tagName !== "BODY") {
          const tag = node.tagName.toLowerCase();
          const parent: Element | null = node.parentElement;
          if (parent) {
            const sameTag = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
            parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(node) + 1})` : tag);
          } else {
            parts.unshift(tag);
          }
          node = parent;
          depth += 1;
        }
        return parts.join(">");
      };

      const label = (el: Element) => {
        const cls = String((el as HTMLElement).className || "").split(/\s+/)[0] || "";
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 16);
        const aria = el.getAttribute("aria-label") ?? "";
        const shown = text || aria || (el as HTMLInputElement).placeholder || "";
        return `${el.tagName.toLowerCase()}${cls ? "." + cls : ""}${shown ? `「${shown}」` : ""} @ ${cssPath(el)}`;
      };

      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
        if ((el as HTMLElement).offsetParent === null && style.position !== "fixed") return false;
        if (el.closest('[aria-hidden="true"],[hidden]')) return false;
        return true;
      };

      /** 元素是否处在一个"横向可滚动"的容器里——那种容器里超出宽度是设计意图 */
      const inScroller = (el: Element) => {
        let node: Element | null = el.parentElement;
        while (node && node !== document.body) {
          const ox = getComputedStyle(node).overflowX;
          if (ox === "auto" || ox === "scroll") return true;
          node = node.parentElement;
        }
        return false;
      };

      const exempt = (el: Element) => allow.some((sel) => { try { return el.matches(sel); } catch { return false; } });

      // ① 页面级横向滚动条：先报结论，再列出到底是谁把页面撑宽的
      const docW = document.documentElement.scrollWidth;
      if (docW > vw + 1) {
        const culprits: string[] = [];
        for (const el of Array.from(document.querySelectorAll("body *"))) {
          if (!visible(el) || inScroller(el)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.right > vw + 1 && rect.left < vw && rect.width > 8) {
            // 只报"最内层"的元凶，父级被撑宽是结果不是原因
            if (!Array.from(el.children).some((c) => c.getBoundingClientRect().right > vw + 1)) {
              culprits.push(`${label(el)} right=${Math.round(rect.right)}`);
            }
          }
        }
        out.push({
          kind: "页面横向滚动",
          detail: `scrollWidth=${docW} > 视口${vw}（超出 ${docW - vw}px）${culprits.length ? "；元凶：" + culprits.slice(0, 5).join(" / ") : "；未定位到具体元素，可能是 margin/负边距或伪元素"}`
        });
      }

      const controls = Array.from(
        document.querySelectorAll("button, a[href], input, select, textarea, [role='button'], [role='tab'], [role='link'], summary")
      ).filter(visible);

      for (const el of controls) {
        const rect = el.getBoundingClientRect();

        // ② 溢出视口：只算"起点在屏内、终点在屏外"的，避免把画布外的抽屉/轮播误判
        if (!inScroller(el)) {
          if (rect.right > vw + 1 && rect.left >= -1 && rect.left < vw) {
            out.push({ kind: "控件溢出视口右侧", detail: `${label(el)} · right=${Math.round(rect.right)} > ${vw}` });
          }
          if (rect.left < -1 && rect.right > 1) {
            out.push({ kind: "控件溢出视口左侧", detail: `${label(el)} · left=${Math.round(rect.left)} < 0` });
          }
        }

        // ④ 热区：低于 40×40 手指点不准（WCAG 2.2 / iOS HIG / Material 的共同下限）
        // 不限"当前是否在首屏内"——首屏外的按钮滚下去照样要点，
        // 按首屏过滤会让结果随视口高度漂移（同一页 844 高报 1 条、932 高报 3 条）
        if (!exempt(el)) {
          const w = Math.round(rect.width);
          const h = Math.round(rect.height);
          if (w < MIN_TAP || h < MIN_TAP) {
            out.push({ kind: "热区过小", detail: `${label(el)} · ${w}×${h} < ${MIN_TAP}×${MIN_TAP}` });
          }
        }
      }

      // ③ 重叠：同屏可交互元素两两相交，面积占比超过阈值即判定压盖
      for (let i = 0; i < controls.length; i++) {
        for (let j = i + 1; j < controls.length; j++) {
          const a = controls[i];
          const b = controls[j];
          if (a.contains(b) || b.contains(a)) continue;
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          const ow = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
          const oh = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
          if (ow <= 1 || oh <= 1) continue;
          const ratio = (ow * oh) / Math.max(1, Math.min(ra.width * ra.height, rb.width * rb.height));
          if (ratio > MAX_OVERLAP_RATIO) {
            out.push({
              kind: "控件重叠",
              detail: `${Math.round(ratio * 100)}% · ${label(a)} × ${label(b)} · 交叠区 ${Math.round(ow)}×${Math.round(oh)}px`
            });
          }
        }
      }

      return out;
    },
    { allow: allowlist, MIN_TAP, MAX_OVERLAP_RATIO }
  );
}

/** 清空登录态，让下一次 /login 不会被"已登录自动跳首页"拦截 */
async function resetSession(page: Page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    try { window.sessionStorage.clear(); window.localStorage.clear(); } catch { /* 存储受限环境忽略 */ }
  });
}

async function login(page: Page, role: "user" | "expert" | "admin", username: string, password: string) {
  await resetSession(page);
  await page.goto(`${BASE}/login?role=${role}`, { waitUntil: "domcontentloaded" });
  await page.getByPlaceholder(/账号/).first().waitFor({ state: "visible", timeout: 15_000 });
  await page.getByPlaceholder(/账号/).first().fill(username);
  await page.getByPlaceholder("输入密码").first().fill(password);
  const agree = page.locator(".auth-agreement input");
  if (await agree.count()) await agree.first().check();
  await page.getByRole("button", { name: "登录", exact: true }).first().click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 15_000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  if (page.url().includes("/login")) {
    const notice = await page.locator(".auth-notice, .toast").first().textContent().catch(() => null);
    throw new Error(`${role} 登录失败，仍停留在登录页${notice ? `：${notice.trim()}` : ""}`);
  }
}

/** 访问一条路由并跑完全部检查 */
async function auditRoute(
  page: Page,
  route: string,
  name: string,
  drainConsole: () => string[],
  allowlist: string[]
): Promise<Problem[]> {
  drainConsole(); // 丢弃上一页遗留
  await page.goto(`${BASE}${route}`, { waitUntil: "domcontentloaded" });
  // networkidle 在有轮询/长连接的页面永不触发，超时兜底后再给一次布局稳定的时间
  await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => undefined);
  await page.waitForTimeout(700);

  const geo = await geometryProblems(page, allowlist);
  const problems: Problem[] = geo.map((g) => ({ route, name, kind: g.kind, detail: g.detail }));
  for (const message of drainConsole()) {
    problems.push({ route, name, kind: "控制台报错", detail: message });
  }
  return problems;
}

for (const vp of VIEWPORTS) {
  test.describe(`移动端回归 ${vp.label}`, () => {
    // isMobile 必须为 false，否则横向溢出永远测不出来——理由与实测数据见文件头
    test.use({ viewport: { width: vp.width, height: vp.height }, isMobile: false, hasTouch: true });

    test(`${vp.width}×${vp.height}：游客 / 用户 / 管理端 / 专家端全量体检`, async ({ page }, testInfo) => {
      test.setTimeout(180_000);

      const consoleBuffer: string[] = [];
      page.on("console", (message) => {
        if (message.type() !== "error") return;
        const text = message.text();
        if (CONSOLE_NOISE.test(text)) return;
        consoleBuffer.push(text.replace(/\s+/g, " ").slice(0, 180));
      });
      page.on("pageerror", (error) => consoleBuffer.push(`未捕获异常：${error.message.replace(/\s+/g, " ").slice(0, 180)}`));
      const drainConsole = () => consoleBuffer.splice(0, consoleBuffer.length);

      const allowlist = TAP_TARGET_ALLOWLIST.map((item) => item.selector);
      const all: Problem[] = [];
      const matrix: { route: string; name: string; count: number }[] = [];

      const run = async (routes: [string, string][]) => {
        for (const [route, name] of routes) {
          const found = await auditRoute(page, route, name, drainConsole, allowlist);
          all.push(...found);
          matrix.push({ route, name, count: found.length });
        }
      };

      await resetSession(page);
      await run(GUEST_ROUTES);

      await login(page, "user", TEST_USER_USERNAME, process.env.PUBLIC_USER_PASSWORD ?? TEST_PASSWORD);
      await run(USER_ROUTES);

      await login(page, "admin", TEST_ADMIN_USERNAME, process.env.PUBLIC_ADMIN_PASSWORD ?? TEST_PASSWORD);
      await run(ADMIN_ROUTES);

      await login(page, "expert", TEST_EXPERT_USERNAME, process.env.PUBLIC_EXPERT_PASSWORD ?? TEST_PASSWORD);
      await run(EXPERT_ROUTES);

      // ---- 报告：先按路由列矩阵，再按问题类型汇总，最后逐条明细 ----
      const lines: string[] = [];
      lines.push(`\n══ 移动端回归报告 · 视口 ${vp.width}×${vp.height} ══`);
      for (const row of matrix) {
        lines.push(`  ${row.count === 0 ? "✓" : "✗"} ${row.name} (${row.route})${row.count ? ` — ${row.count} 项` : ""}`);
      }

      const byKind = new Map<string, number>();
      for (const problem of all) byKind.set(problem.kind, (byKind.get(problem.kind) ?? 0) + 1);
      if (byKind.size) {
        lines.push("\n  ── 按类型汇总 ──");
        for (const [kind, count] of [...byKind.entries()].sort((a, b) => b[1] - a[1])) {
          lines.push(`  ${kind}：${count} 项`);
        }
        lines.push("\n  ── 明细（路由 · 类型 · 元素 · 实测值）──");
        for (const problem of all.slice(0, 60)) {
          lines.push(`  [${vp.label}] ${problem.route} · ${problem.kind} · ${problem.detail}`);
        }
        if (all.length > 60) lines.push(`  ……控制台仅展示前 60 项，完整 ${all.length} 项见 mobile-audit-report.json 附件`);
      }
      console.log(lines.join("\n") + "\n");

      await testInfo.attach("mobile-audit-report.json", {
        body: Buffer.from(JSON.stringify({ viewport: vp, matrix, problems: all }, null, 2)),
        contentType: "application/json"
      });

      const failedRoutes = matrix.filter((row) => row.count > 0);
      expect(
        failedRoutes.map((row) => `${row.route}(${row.count})`),
        `视口 ${vp.width}px：${failedRoutes.length}/${matrix.length} 个页面存在移动端缺陷，共 ${all.length} 项，明细见上方输出`
      ).toEqual([]);
    });
  });
}

test.describe("移动端横屏回归", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: false, hasTouch: true });

  test("844×390：公共关键路径不横向溢出且顶栏不过度占屏", async ({ page }, testInfo) => {
    const routes: [string, string][] = [["/", "首页"], ["/resources", "资源导航"], ["/graph", "知识图谱"], ["/login", "登录页"]];
    const problems: Problem[] = [];
    const consoleBuffer: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error" && !CONSOLE_NOISE.test(message.text())) consoleBuffer.push(message.text());
    });
    const drainConsole = () => consoleBuffer.splice(0, consoleBuffer.length);
    const allowlist = TAP_TARGET_ALLOWLIST.map((item) => item.selector);

    for (const [route, name] of routes) {
      problems.push(...await auditRoute(page, route, name, drainConsole, allowlist));
      const headerHeight = await page.locator(".topbar").evaluate((header) => header.getBoundingClientRect().height);
      if (headerHeight > 98) problems.push({ route, name, kind: "顶栏占屏过高", detail: `${Math.round(headerHeight)}px > 横屏高度的 25%` });
    }

    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
    await testInfo.attach("landscape-home.png", { body: await page.screenshot(), contentType: "image/png" });
    await testInfo.attach("landscape-audit-report.json", {
      body: Buffer.from(JSON.stringify({ viewport: { width: 844, height: 390 }, problems }, null, 2)),
      contentType: "application/json"
    });
    expect(problems, problems.map((item) => `${item.route} · ${item.kind} · ${item.detail}`).join("\n")).toEqual([]);
  });
});
