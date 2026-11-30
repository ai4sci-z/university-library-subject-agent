import { test } from "@playwright/test";
const BASE = process.env.PUBLIC_BASE_URL!;
test.setTimeout(600000);
test("流式刷新率诊断", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/login`);
  await page.getByPlaceholder(/账号/).fill("121212");
  await page.getByPlaceholder("输入密码").fill("121212");
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForTimeout(3000);
  await page.goto(`${BASE}/chat`);
  await page.waitForSelector(".chat-input", { timeout: 30000 });

  await page.evaluate(() => {
    const w = window as any;
    w.__p = { dom: 0, frames: 0, samples: [] as any[] };
    new MutationObserver(() => { w.__p.dom++; })
      .observe(document.querySelector(".chat-scroll") || document.body, { childList: true, subtree: true, characterData: true });
    const tick = () => { w.__p.frames++; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });

  await page.locator(".chat-input input[placeholder]").fill("请详细介绍高校图书馆学科服务的完整体系，包括发展历程、组织架构、核心业务、人才要求、评价机制、国内外对比、以及未来五年的发展趋势，每部分都要展开说明");
  await page.locator(".send-btn").click();
  await page.waitForFunction(() => (document.querySelector(".chat-body")?.textContent?.length ?? 0) > 40, { timeout: 240000 });

  // 每 500ms 采一次样，看流式过程中的真实节奏
  const series = await page.evaluate(async () => {
    const w = window as any;
    const out: { t: number; chars: number; dom: number; frames: number }[] = [];
    const body = () => document.querySelector(".chat-body")?.textContent?.length ?? 0;
    for (let i = 0; i < 12; i++) {
      out.push({ t: i * 0.5, chars: body(), dom: w.__p.dom, frames: w.__p.frames });
      await new Promise((r) => setTimeout(r, 500));
    }
    return out;
  });
  let peakDom = 0, peakChars = 0;
  for (let i = 1; i < series.length; i++) {
    const dDom = (series[i].dom - series[i - 1].dom) * 2;
    const dCh = (series[i].chars - series[i - 1].chars) * 2;
    if (dCh > 0) { peakDom = Math.max(peakDom, dDom); peakChars = Math.max(peakChars, dCh); }
    console.log(`  第${(i * 0.5).toFixed(1)}秒: 新增${series[i].chars - series[i - 1].chars}字 DOM更新${series[i].dom - series[i - 1].dom}次 帧${series[i].frames - series[i - 1].frames}`);
  }
  console.log(`RESULT 流式高峰: DOM ${peakDom.toFixed(0)}次/秒, 出字 ${peakChars.toFixed(0)}字/秒`);

  const st = await page.evaluate(() => {
    const n = document.querySelector(".chat-scroll") as HTMLElement;
    if (!n) return { err: "无滚动容器" };
    const scrollable = n.scrollHeight - n.clientHeight;
    if (scrollable < 50) return { err: `内容还不够长，无法滚动（可滚 ${scrollable}px）`, scrollable };
    const before = n.scrollTop;
    n.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
    n.scrollTop = Math.max(0, before - 250);
    return { scrollable, before, after: n.scrollTop, moved: Math.abs(n.scrollTop - before) > 5 };
  });
  console.log(`RESULT 滚动: ${JSON.stringify(st)}`);
  await page.waitForTimeout(1500);
  const kept = await page.evaluate(() => {
    const n = document.querySelector(".chat-scroll") as HTMLElement;
    return n ? { distFromBottom: Math.round(n.scrollHeight - n.scrollTop - n.clientHeight) } : null;
  });
  console.log(`RESULT 1.5秒后距底部 ${kept?.distFromBottom}px（>100 说明没被强行拽回）`);
});
