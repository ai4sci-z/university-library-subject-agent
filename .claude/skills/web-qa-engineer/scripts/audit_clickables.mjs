#!/usr/bin/env node
/**
 * audit_clickables.mjs — 运行时点击审计
 *
 * 对每个路由上的每个交互元素逐个点击，观察是否产生任何可观测效应：
 * DOM 变更 / 网络请求 / URL 变化 / console 输出 / 弹窗 / 新窗口 / 下载 / 焦点变化。
 * 四类信号全无 => SUSPECT_DEAD（疑似死按钮）。
 *
 * 依赖：npm i -D playwright && npx playwright install chromium
 *
 * 用法：
 *   node audit_clickables.mjs --base-url http://localhost:3000 \
 *        --routes qa/routes.json --storage-state qa/.auth/userA.json -o qa/click-audit
 */

import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------- args

const USAGE = `
audit_clickables.mjs — 逐个点击审计 Web 应用的交互元素

必填：
  --base-url <url>          应用根地址，例如 http://localhost:3000

路由来源（二者择一或并用）：
  --routes <file.json>      crawl_routes.py 的输出，或字符串数组 JSON
  --route <path>            单个路由，可重复传入

可选：
  -o, --out <dir>           输出目录（默认 qa/click-audit）
  --storage-state <file>    Playwright storageState 登录态文件
  --settle <ms>             点击后观察窗口，默认 1500
  --nav-timeout <ms>        页面加载超时，默认 15000
  --max-per-route <n>       单路由元素上限，默认 60
  --skip-text <regex>       文案匹配则跳过（破坏性操作），
                            默认 退出|注销|登出|logout|sign ?out|支付|付款|结算|注销账户|delete account
  --include-selector <css>  追加要审计的选择器
  --no-reload               不在每个元素前重载页面（快，但状态会互相污染）
  --double-click            对提交类按钮额外做双击测试，检测重复提交防护
  --headed                  显示浏览器窗口
  --viewport <WxH>          默认 1440x900
  --keep-dynamic            保留含参数的动态路由（默认跳过 /:id、/[id]）
  --param <k=v>             动态路由参数取值，可重复，例如 --param id=1
  --slowmo <ms>             Playwright slowMo，调试用
  -h, --help
`;

function parseArgs(argv) {
  const o = {
    baseUrl: null, routes: null, route: [], out: 'qa/click-audit',
    storageState: null, settle: 1500, navTimeout: 15000, maxPerRoute: 60,
    skipText: '退出|注销|登出|logout|sign ?out|支付|付款|结算|delete account',
    includeSelector: [], reload: true, doubleClick: false, headed: false,
    viewport: '1440x900', keepDynamic: false, params: {}, slowmo: 0,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--base-url': o.baseUrl = next(); break;
      case '--routes': o.routes = next(); break;
      case '--route': o.route.push(next()); break;
      case '-o': case '--out': o.out = next(); break;
      case '--storage-state': o.storageState = next(); break;
      case '--settle': o.settle = Number(next()); break;
      case '--nav-timeout': o.navTimeout = Number(next()); break;
      case '--max-per-route': o.maxPerRoute = Number(next()); break;
      case '--skip-text': o.skipText = next(); break;
      case '--include-selector': o.includeSelector.push(next()); break;
      case '--no-reload': o.reload = false; break;
      case '--double-click': o.doubleClick = true; break;
      case '--headed': o.headed = true; break;
      case '--viewport': o.viewport = next(); break;
      case '--keep-dynamic': o.keepDynamic = true; break;
      case '--param': { const [k, ...v] = next().split('='); o.params[k] = v.join('='); break; }
      case '--slowmo': o.slowmo = Number(next()); break;
      case '-h': case '--help': console.log(USAGE); process.exit(0);
      default: console.error(`未知参数: ${a}\n${USAGE}`); process.exit(2);
    }
  }
  if (!o.baseUrl) { console.error('缺少 --base-url\n' + USAGE); process.exit(2); }
  if (!o.routes && o.route.length === 0) o.route.push('/');
  return o;
}

// ------------------------------------------------------------- routes

const DYNAMIC_RE = /[:[{*]|<[^>]+>/;

function loadRoutes(opts) {
  const set = new Set(opts.route);
  if (opts.routes) {
    const raw = JSON.parse(fs.readFileSync(opts.routes, 'utf8'));
    const push = (v) => { if (typeof v === 'string') set.add(v); else if (v && v.path) set.add(v.path); };
    if (Array.isArray(raw)) raw.forEach(push);
    else for (const key of ['frontend', 'routes', 'pages']) if (Array.isArray(raw[key])) raw[key].forEach(push);
  }
  const out = [];
  const skipped = [];
  for (let r of set) {
    if (!r.startsWith('/')) r = '/' + r;
    if (DYNAMIC_RE.test(r)) {
      const filled = r.replace(/:([A-Za-z_]\w*)|\[(\.{3})?([A-Za-z_]\w*)\]|<[^:>]*:?([A-Za-z_]\w*)>/g,
        (m, a, _d, b, c) => opts.params[a || b || c] ?? opts.params.id ?? m);
      if (!DYNAMIC_RE.test(filled)) { out.push(filled); continue; }
      if (!opts.keepDynamic) { skipped.push(r); continue; }
    }
    out.push(r);
  }
  return { routes: out.sort(), skippedDynamic: skipped.sort() };
}

// -------------------------------------------- in-page: collect elements

/* 在页面上下文执行：枚举交互元素并生成稳定选择器。
   不引用外部作用域变量，全部通过参数传入。 */
function collectInPage(extraSelectors) {
  const BASE = [
    'button', 'a[href]', 'input[type="submit"]', 'input[type="button"]', 'input[type="reset"]',
    '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="switch"]', '[role="link"]',
    '[onclick]', 'summary',
  ].concat(extraSelectors || []);

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    if (s.pointerEvents === 'none') return false;
    return true;
  }

  function unique(sel) {
    try { return document.querySelectorAll(sel).length === 1; } catch { return false; }
  }

  function attrSel(name, value) {
    return `[${name}="${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
  }

  function cssPath(el) {
    for (const attr of ['data-testid', 'data-test-id', 'data-test', 'data-cy']) {
      const v = el.getAttribute(attr);
      if (v) { const s = attrSel(attr, v); if (unique(s)) return s; }
    }
    // 跳过明显自动生成的 id（React useId 形如 :r1: ，或纯随机 hash）
    if (el.id && !/^[:.]|^[0-9]|^(radix|headless|mui)-|^:r/.test(el.id)) {
      const s = `#${CSS.escape(el.id)}`;
      if (unique(s)) return s;
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id && !/^[:.]|^:r/.test(node.id) && unique(`#${CSS.escape(node.id)}`)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }

  const seen = new Set();
  const out = [];
  for (const sel of BASE) {
    let nodes;
    try { nodes = document.querySelectorAll(sel); } catch { continue; }
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el)) continue;
      const text = (el.innerText || el.value || el.getAttribute('aria-label') ||
        el.getAttribute('title') || el.getAttribute('placeholder') || '')
        .replace(/\s+/g, ' ').trim().slice(0, 80);
      const href = el.getAttribute('href');
      const inert =
        el.disabled === true ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.getAttribute('aria-current') !== null ||
        el.getAttribute('aria-selected') === 'true' ||
        (el.className && typeof el.className === 'string' && /\b(disabled|is-active|active|selected|current)\b/.test(el.className));
      out.push({
        selector: cssPath(el),
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || null,
        type: el.getAttribute('type') || null,
        text,
        href,
        testid: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || null,
        inForm: !!el.closest('form'),
        inert,
        placeholderHref: href !== null && /^(#|javascript:)/.test(href.trim()),
        noHandlerAttrs: !el.hasAttribute('onclick') && !el.hasAttribute('href'),
      });
    }
  }
  return out;
}

/* 安装信号采集器：MutationObserver + 焦点/滚动/URL 快照 */
function installProbeInPage() {
  window.__qa = { mut: 0, urlAtStart: location.href, focus: document.activeElement && document.activeElement.tagName + '#' + (document.activeElement.id || ''), scroll: window.scrollY };
  if (window.__qaObserver) window.__qaObserver.disconnect();
  window.__qaObserver = new MutationObserver((list) => { window.__qa.mut += list.length; });
  window.__qaObserver.observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, characterData: true,
  });
}

function readProbeInPage() {
  const a = document.activeElement;
  return {
    mutations: window.__qa ? window.__qa.mut : -1,
    urlChanged: window.__qa ? location.href !== window.__qa.urlAtStart : false,
    url: location.href,
    focusChanged: window.__qa ? (a && a.tagName + '#' + (a.id || '')) !== window.__qa.focus : false,
    scrollChanged: window.__qa ? Math.abs(window.scrollY - window.__qa.scroll) > 4 : false,
    visibleErrorText: (() => {
      const nodes = document.querySelectorAll('[role="alert"], .error, .ant-message-error, .el-message--error, .Toastify__toast--error');
      for (const n of nodes) { const t = (n.innerText || '').trim(); if (t) return t.slice(0, 200); }
      return null;
    })(),
  };
}

// ---------------------------------------------------------------- main

async function main() {
  const opts = parseArgs(process.argv);
  let chromium;
  try { ({ chromium } = await import('playwright')); }
  catch {
    console.error('未找到 playwright。请先执行：npm i -D playwright && npx playwright install chromium');
    process.exit(3);
  }

  const { routes, skippedDynamic } = loadRoutes(opts);
  const [vw, vh] = opts.viewport.split('x').map(Number);
  const outDir = path.resolve(opts.out);
  const shotDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(shotDir, { recursive: true });

  const skipRe = opts.skipText ? new RegExp(opts.skipText, 'i') : null;
  const submitRe = /提交|保存|确认|创建|新建|下单|发送|submit|save|create|confirm|send|apply/i;

  const browser = await chromium.launch({ headless: !opts.headed, slowMo: opts.slowmo });
  const context = await browser.newContext({
    viewport: { width: vw, height: vh },
    storageState: opts.storageState && fs.existsSync(opts.storageState) ? opts.storageState : undefined,
  });
  // 关闭动画，降低误判与 flake
  await context.addInitScript(() => {
    const s = document.createElement('style');
    s.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}';
    document.addEventListener('DOMContentLoaded', () => document.head.appendChild(s));
  });

  const page = await context.newPage();
  page.setDefaultTimeout(opts.navTimeout);

  // ---- 事件采集
  let bucket = null;                       // 当前点击窗口的信号桶
  const newBucket = () => ({ requests: [], httpErrors: [], consoleErrors: [], pageErrors: [], dialogs: [], popups: [], downloads: [] });
  page.on('request', (r) => { if (bucket) bucket.requests.push(`${r.method()} ${r.url()}`); });
  page.on('response', (r) => {
    if (bucket && r.status() >= 400) bucket.httpErrors.push(`${r.status()} ${r.request().method()} ${r.url()}`);
  });
  page.on('console', (m) => {
    if (bucket && (m.type() === 'error' || m.type() === 'warning')) {
      bucket.consoleErrors.push(`[${m.type()}] ${m.text().slice(0, 300)}`);
    }
  });
  page.on('pageerror', (e) => { if (bucket) bucket.pageErrors.push(String(e.message || e).slice(0, 300)); });
  page.on('dialog', async (d) => {
    if (bucket) bucket.dialogs.push(`${d.type()}: ${d.message().slice(0, 200)}`);
    await d.dismiss().catch(() => {});          // 默认取消，避免误执行破坏性操作
  });
  page.on('download', (d) => { if (bucket) bucket.downloads.push(d.suggestedFilename()); });
  context.on('page', async (p) => {
    if (bucket) bucket.popups.push(p.url());
    if (p !== page) await p.close().catch(() => {});
  });

  const goto = async (route) => {
    const url = new URL(route, opts.baseUrl).href;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts.navTimeout });
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    return url;
  };

  const findings = [];
  const routeStats = [];

  for (const route of routes) {
    process.stderr.write(`\n[route] ${route}\n`);
    let loadBucket = newBucket();
    bucket = loadBucket;
    let url;
    try { url = await goto(route); }
    catch (e) {
      bucket = null;
      findings.push({ route, status: 'ROUTE_LOAD_FAILED', detail: String(e.message || e).slice(0, 300) });
      routeStats.push({ route, elements: 0, loadFailed: true });
      continue;
    }
    bucket = null;
    if (loadBucket.pageErrors.length || loadBucket.httpErrors.length) {
      findings.push({
        route, status: 'PAGE_LOAD_ERROR',
        pageErrors: loadBucket.pageErrors, httpErrors: loadBucket.httpErrors.slice(0, 10),
      });
    }

    let elements = await page.evaluate(collectInPage, opts.includeSelector);
    const total = elements.length;
    if (elements.length > opts.maxPerRoute) elements = elements.slice(0, opts.maxPerRoute);
    routeStats.push({ route, elements: total, audited: elements.length });
    process.stderr.write(`  ${total} 个交互元素，审计 ${elements.length} 个\n`);

    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const id = `${route.replace(/[^\w]+/g, '_')}__${i}`;
      const base = {
        route, index: i, text: el.text, selector: el.selector, tag: el.tag,
        role: el.role, testid: el.testid, href: el.href, inForm: el.inForm,
      };

      if (skipRe && el.text && skipRe.test(el.text)) {
        findings.push({ ...base, status: 'SKIPPED_BY_RULE', reason: '文案匹配 --skip-text（破坏性操作）' });
        continue;
      }
      if (el.inert) {
        findings.push({ ...base, status: 'SKIPPED_INERT', reason: 'disabled / aria-disabled / aria-current / active' });
        continue;
      }

      if (opts.reload && i > 0) {
        try { await goto(route); } catch { /* 下面按 NOT_FOUND 处理 */ }
      }

      const handle = await page.$(el.selector).catch(() => null);
      if (!handle) {
        findings.push({ ...base, status: 'SKIPPED_NOT_FOUND', reason: '重载后选择器失效（动态渲染/虚拟列表）' });
        continue;
      }

      const before = path.join(shotDir, `${id}.before.png`);
      await page.screenshot({ path: before }).catch(() => {});

      await page.evaluate(installProbeInPage);
      bucket = newBucket();
      let clickError = null;
      try {
        await handle.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await handle.click({ timeout: 4000, trial: false });
      } catch (e) {
        clickError = String(e.message || e).split('\n')[0].slice(0, 240);
      }
      await page.waitForTimeout(opts.settle);

      let probe;
      try { probe = await page.evaluate(readProbeInPage); }
      catch { probe = { mutations: -1, urlChanged: true, url: page.url(), focusChanged: false, scrollChanged: false, visibleErrorText: null, note: '页面已导航，探针丢失' }; }
      const sig = bucket;
      bucket = null;

      const meaningfulRequests = sig.requests.filter((r) => !/\.(png|jpe?g|svg|gif|woff2?|css|ico|map)(\?|$)/i.test(r));
      const hadEffect = probe.mutations > 0 || probe.urlChanged || probe.focusChanged ||
        probe.scrollChanged || meaningfulRequests.length > 0 || sig.dialogs.length > 0 ||
        sig.popups.length > 0 || sig.downloads.length > 0 || sig.pageErrors.length > 0 ||
        sig.consoleErrors.length > 0;

      let status;
      if (clickError) status = 'CLICK_BLOCKED';
      else if (sig.pageErrors.length) status = 'JS_ERROR';
      else if (sig.httpErrors.length) status = 'HTTP_ERROR';
      else if (!hadEffect) status = 'SUSPECT_DEAD';
      else status = 'OK';

      const rec = {
        ...base, status,
        clickError,
        signals: {
          mutations: probe.mutations,
          urlChanged: probe.urlChanged,
          urlAfter: probe.url,
          focusChanged: probe.focusChanged,
          scrollChanged: probe.scrollChanged,
          requests: meaningfulRequests.slice(0, 8),
          httpErrors: sig.httpErrors.slice(0, 8),
          pageErrors: sig.pageErrors.slice(0, 5),
          consoleErrors: sig.consoleErrors.slice(0, 5),
          dialogs: sig.dialogs,
          popups: sig.popups,
          downloads: sig.downloads,
          visibleErrorText: probe.visibleErrorText,
        },
        hints: [
          el.placeholderHref ? 'href 为占位值（# 或 javascript:）' : null,
          el.inForm && el.tag === 'button' && !el.type ? 'form 内 button 未声明 type，默认会触发表单提交' : null,
        ].filter(Boolean),
      };

      if (status !== 'OK') {
        const after = path.join(shotDir, `${id}.after.png`);
        await page.screenshot({ path: after }).catch(() => {});
        rec.screenshots = { before: path.relative(outDir, before), after: path.relative(outDir, after) };
      } else {
        fs.rmSync(before, { force: true });
      }

      // 双击测试：检测重复提交防护
      if (opts.doubleClick && status === 'OK' && submitRe.test(el.text || '')) {
        try {
          await goto(route);
          const h2 = await page.$(el.selector);
          if (h2) {
            bucket = newBucket();
            await h2.click({ timeout: 3000 }).catch(() => {});
            await h2.click({ timeout: 1000, force: true }).catch(() => {});
            await page.waitForTimeout(opts.settle);
            const d = bucket; bucket = null;
            const posts = d.requests.filter((r) => /^(POST|PUT|PATCH|DELETE)/.test(r));
            rec.doubleClick = { writeRequests: posts.length, sample: posts.slice(0, 4) };
            if (posts.length > 1) {
              rec.hints.push(`双击产生 ${posts.length} 次写请求，缺少去重/幂等保护`);
              rec.status = 'DOUBLE_SUBMIT';
            }
          }
        } catch { /* 忽略 */ }
      }

      findings.push(rec);
      process.stderr.write(`  [${rec.status}] ${(el.text || el.selector).slice(0, 50)}\n`);
    }
  }

  await browser.close();

  // ------------------------------------------------------------ report
  const counts = {};
  for (const f of findings) counts[f.status] = (counts[f.status] || 0) + 1;

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: opts.baseUrl,
    options: { settle: opts.settle, maxPerRoute: opts.maxPerRoute, reload: opts.reload, skipText: opts.skipText },
    routes: routeStats,
    skippedDynamicRoutes: skippedDynamic,
    counts,
    findings,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));

  const ORDER = ['CLICK_BLOCKED', 'JS_ERROR', 'HTTP_ERROR', 'DOUBLE_SUBMIT', 'SUSPECT_DEAD',
    'ROUTE_LOAD_FAILED', 'PAGE_LOAD_ERROR', 'SKIPPED_NOT_FOUND', 'SKIPPED_INERT', 'SKIPPED_BY_RULE', 'OK'];
  const L = [];
  L.push('# 点击审计报告', '');
  L.push(`- 生成时间：${report.generatedAt}`);
  L.push(`- Base URL：${opts.baseUrl}`);
  L.push(`- 路由数：${routeStats.length}，交互元素总数：${routeStats.reduce((a, b) => a + (b.elements || 0), 0)}`);
  if (skippedDynamic.length) L.push(`- 跳过的动态路由（需 --param 提供取值）：${skippedDynamic.join(', ')}`);
  L.push('', '## 汇总', '', '| 状态 | 数量 | 说明 |', '|---|---|---|');
  const DESC = {
    CLICK_BLOCKED: '点不到：被遮挡/不可见/pointer-events，用户视角即“点不动”',
    JS_ERROR: '点击后抛出未捕获异常，确定缺陷',
    HTTP_ERROR: '点击后请求返回 4xx/5xx，确定缺陷',
    DOUBLE_SUBMIT: '双击产生多次写请求，缺少幂等保护',
    SUSPECT_DEAD: '无任何可观测效应，疑似未接线，需人工复核',
    ROUTE_LOAD_FAILED: '路由无法加载',
    PAGE_LOAD_ERROR: '页面加载阶段即有异常或失败请求',
    SKIPPED_NOT_FOUND: '重载后元素消失，未审计',
    SKIPPED_INERT: '本就处于禁用/选中态，跳过',
    SKIPPED_BY_RULE: '按 --skip-text 规则跳过',
    OK: '有可观测效应',
  };
  for (const s of ORDER) if (counts[s]) L.push(`| ${s} | ${counts[s]} | ${DESC[s] || ''} |`);

  for (const s of ORDER) {
    if (s === 'OK' || !counts[s]) continue;
    L.push('', `## ${s}（${counts[s]}）`, '');
    for (const f of findings.filter((x) => x.status === s)) {
      L.push(`### ${f.route} — ${f.text || '(无文案)'}`);
      L.push(`- 选择器：\`${f.selector || '-'}\``);
      if (f.testid) L.push(`- data-testid：\`${f.testid}\``);
      if (f.href) L.push(`- href：\`${f.href}\``);
      if (f.clickError) L.push(`- 点击失败：${f.clickError}`);
      if (f.detail) L.push(`- 详情：${f.detail}`);
      if (f.reason) L.push(`- 原因：${f.reason}`);
      if (f.signals) {
        const g = f.signals;
        L.push(`- 信号：mutations=${g.mutations} urlChanged=${g.urlChanged} focusChanged=${g.focusChanged} scrollChanged=${g.scrollChanged} requests=${g.requests.length}`);
        if (g.requests.length) L.push(`- 请求：${g.requests.map((r) => `\`${r}\``).join(', ')}`);
        if (g.httpErrors.length) L.push(`- HTTP 错误：${g.httpErrors.map((r) => `\`${r}\``).join(', ')}`);
        if (g.pageErrors.length) L.push(`- JS 异常：${g.pageErrors.map((r) => `\`${r}\``).join('; ')}`);
        if (g.consoleErrors.length) L.push(`- console：${g.consoleErrors.map((r) => `\`${r}\``).join('; ')}`);
        if (g.visibleErrorText) L.push(`- 页面错误提示：${g.visibleErrorText}`);
        if (g.dialogs.length) L.push(`- 弹窗：${g.dialogs.join('; ')}`);
      }
      if (f.doubleClick) L.push(`- 双击写请求数：${f.doubleClick.writeRequests}`);
      if (f.hints && f.hints.length) L.push(`- 提示：${f.hints.join('；')}`);
      if (f.screenshots) L.push(`- 截图：\`${f.screenshots.before}\` → \`${f.screenshots.after}\``);
      L.push('');
    }
  }
  L.push('', '---', '',
    '复核指引：`JS_ERROR` / `HTTP_ERROR` / `DOUBLE_SUBMIT` / `CLICK_BLOCKED` 为确定缺陷，可直接进缺陷清单。',
    '`SUSPECT_DEAD` 需人工复核，常见假阳性：异步耗时超过观察窗口（调大 --settle）、纯 canvas/WebGL 渲染、',
    '点击效果由 CSS :active 呈现而无 DOM 变更。');
  fs.writeFileSync(path.join(outDir, 'report.md'), L.join('\n'));

  console.log(`\n完成。报告：${path.join(outDir, 'report.md')}`);
  console.log(Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' '));
  const hard = (counts.JS_ERROR || 0) + (counts.HTTP_ERROR || 0) + (counts.CLICK_BLOCKED || 0) + (counts.DOUBLE_SUBMIT || 0);
  process.exitCode = hard > 0 ? 1 : 0;     // 便于 CI 门禁
}

main().catch((e) => { console.error(e); process.exit(1); });
