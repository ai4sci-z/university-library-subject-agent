import { test } from "@playwright/test";
const BASE = process.env.BASE || "http://localhost:8080";
const DIR = "/private/tmp/claude-501/-Applications/edf579d8-fb99-4daf-bb40-0c15b7e03c5b/scratchpad/m2";
test.setTimeout(1800000);

const GUEST = ["/", "/resources", "/resources/1", "/chat", "/journals", "/journals/1", "/events", "/events/1",
  "/frontier", "/frontier/1", "/graph", "/experts", "/experts/1", "/subject/1", "/help", "/login", "/register", "/forgot-password", "/terms"];
const USER = ["/", "/chat", "/profile", "/experts/1", "/events/1"];
const EXPERT = ["/expert", "/expert/consultations", "/expert/profile"];
const ADMIN = ["/admin", "/admin/resources", "/admin/journals", "/admin/journal-reviews", "/admin/events",
  "/admin/frontier", "/admin/experts", "/admin/consultations", "/admin/users", "/admin/roles", "/admin/user-center",
  "/admin/publications", "/admin/feedback", "/admin/partners", "/admin/friend-links", "/admin/help",
  "/admin/analytics", "/admin/llm-ops", "/admin/llm"];

// 缺陷扫描。竖排判据改成「每行几个字」——上一版按元素宽度判断，
// 漏掉了「开启新对话」那种宽 55px、字号 14px 却一字一行的按钮。
const SCAN = `(() => {
  const out = { vertical: [], overflow: [], clipped: [], tiny: [], empty: false, hScroll: false, overlap: [] };
  out.hScroll = document.documentElement.scrollWidth > window.innerWidth + 1;
  const main = document.querySelector("main, #app, .page-content") || document.body;
  out.empty = (main.innerText || "").trim().length < 30;
  for (const el of document.querySelectorAll("body *")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.05) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent || "").join("").trim();
    const id = el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).slice(0,2).join(".") : "");
    if (own.length >= 2 && /[\\u4e00-\\u9fa5]/.test(own)) {
      const fs = parseFloat(cs.fontSize);
      const lh = parseFloat(cs.lineHeight) || fs * 1.5;
      const lines = Math.max(1, Math.round(r.height / lh));
      const perLine = own.length / lines;
      // 每行不到 1.6 个字、且总共至少 3 个字 → 判为被压成竖排
      if (lines >= 2 && perLine < 1.6 && own.length >= 3) out.vertical.push(id + ' "' + own.slice(0,10) + '" ' + lines + '行/' + own.length + '字 w=' + Math.round(r.width));
      if (fs < 12 && el.tagName !== "I") out.tiny.push(id + " " + fs + "px");
      if (el.scrollWidth > el.clientWidth + 2 && cs.overflow !== "visible" && cs.textOverflow !== "ellipsis") out.clipped.push(id + ' "' + own.slice(0,10) + '"');
    }
    if (cs.position !== "fixed" && (r.right > window.innerWidth + 2 || r.left < -2)) {
      let p = el.parentElement, clipped = false;
      while (p) { const pcs = getComputedStyle(p); if (pcs.overflowX !== "visible") { clipped = true; break; } p = p.parentElement; }
      if (!clipped) out.overflow.push(id + " right=" + Math.round(r.right));
    }
  }
  const uniq = a => [...new Set(a)].slice(0, 5);
  return { vertical: uniq(out.vertical), overflow: uniq(out.overflow), clipped: uniq(out.clipped), tiny: uniq(out.tiny), empty: out.empty, hScroll: out.hScroll };
})()`;

async function login(page: any, account: string, pw: string, roleBtn?: RegExp) {
  await page.goto(`${BASE}/login`);
  await page.waitForTimeout(1200);
  if (roleBtn) { const b = page.getByRole("button", { name: roleBtn }); if (await b.count()) await b.first().click(); }
  await page.getByPlaceholder(/账号/).fill(account);
  await page.getByPlaceholder("输入密码").fill(pw);
  const cb = page.locator(".auth-agreement input"); if (await cb.count()) await cb.check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForTimeout(3500);
}

async function sweep(page: any, tag: string, paths: string[]) {
  for (const p of paths) {
    const name = `${tag}${p.replace(/\//g, "_") || "_home"}`;
    try {
      await page.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1900);
      await page.screenshot({ path: `${DIR}/${name}.png`, fullPage: false });
      const r = await page.evaluate(SCAN);
      const bad = r.vertical.length || r.overflow.length || r.clipped.length || r.tiny.length || r.empty || r.hScroll;
      if (bad) {
        console.log(`BAD ${tag} ${p}`);
        if (r.empty) console.log(`   空页面`);
        if (r.hScroll) console.log(`   横向滚动`);
        if (r.vertical.length) console.log(`   竖排: ${r.vertical.join(" ; ")}`);
        if (r.overflow.length) console.log(`   溢出: ${r.overflow.join(" ; ")}`);
        if (r.clipped.length) console.log(`   裁切: ${r.clipped.join(" ; ")}`);
        if (r.tiny.length) console.log(`   小字: ${r.tiny.join(" ; ")}`);
      } else console.log(`OK  ${tag} ${p}`);
    } catch (e) {
      console.log(`ERR ${tag} ${p} ${(e as Error).message.slice(0, 70)}`);
    }
  }
}

test("移动端全站遍历", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  console.log("===== 游客 =====");
  await sweep(page, "游客", GUEST);
  console.log("===== 普通用户 =====");
  await login(page, "121212", "121212");
  await sweep(page, "用户", USER);
  console.log("===== 管理员 =====");
  await page.context().clearCookies();
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); }).catch(() => {});
  await login(page, "admin", "Admin123!", /管理员/);
  await sweep(page, "管理", ADMIN);
});
