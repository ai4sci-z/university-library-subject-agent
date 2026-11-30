import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(scriptDirectory, "..");
const distDirectory = path.join(projectDirectory, "dist");
const sourceHtmlPath = path.join(distDirectory, "index.html");
const previewDirectory = path.resolve(projectDirectory, "..", "preview");
const outputHtmlPath = path.join(previewDirectory, "学科智能体.html");
const freshOutputHtmlPath = path.join(previewDirectory, "学科智能体-直接打开.html");
const fallbackSubjects = ["哲学", "经济学", "法学", "教育学", "文学", "历史学", "理学", "工学", "农学", "医学", "管理学", "艺术学", "交叉学科"];
const fallbackIcons = ["◈", "▥", "⚖", "⌁", "文", "史", "∑", "⚙", "♧", "✚", "▤", "◐", "∞"];
const fallbackNav = [["首页", "/"], ["学科资源", "/resources"], ["智能问答", "/chat"], ["期刊导航", "/journals"], ["学术活动", "/events"], ["前沿动态", "/frontier"], ["知识图谱", "/graph"], ["专家学者", "/experts"], ["帮助", "/help"]];
const fallbackQuickLinks = [["◉", "AI智能问答", "研究问题即时解答", "/chat"], ["▥", "学科资源", "多类型资源聚合检索", "/resources"], ["◎", "期刊导航", "投稿与核心期刊指引", "/journals"], ["♙", "专家学者", "连接学科领域专家", "/experts"]];

const fallbackMarkup = `
  <header class="sticky top-0 z-40 border-b border-slate-100 bg-white/95 backdrop-blur-xl">
    <div class="mx-auto flex h-[66px] max-w-[1260px] items-center gap-6 px-6">
      <a href="#/" class="flex items-center gap-2 whitespace-nowrap text-[15px] font-semibold"><span class="grid h-[31px] w-[31px] place-items-center rounded-full bg-gradient-to-br from-sky-400 to-brand-600 text-white shadow-md">✦</span>学科智能体服务</a>
      <nav class="hidden h-full flex-1 justify-center gap-[21px] md:flex">${fallbackNav.map(([label, route]) => `<a href="#${route}" class="flex items-center border-b-2 border-transparent text-xs text-slate-600">${label}</a>`).join("")}</nav>
      <a class="text-sm text-amber-500" href="#/login">登录</a>
    </div>
  </header>
  <main>
    <div class="reference-home">
      <section class="reference-hero">
        <div class="reference-collage" aria-hidden="true">${Array.from({ length: 8 }, (_, index) => `<span class="reference-tile reference-t${index + 1}"></span>`).join("")}</div>
        <div class="reference-glass"><span class="reference-en">LIBRARY SUBJECT AGENT</span><h1>智联学科资源<br><em>赋能学术探索</em></h1><p>聚合高校图书馆优质学科资源，以人工智能连接知识与研究，<br>为高校师生提供一站式学术支持。</p><div class="reference-hero-buttons"><a class="reference-btn reference-primary" href="#/login">登录开始探索 →</a><a class="reference-btn reference-ghost" href="#subject-entry">以游客身份开始探索</a></div><div class="reference-notes"><span>✓ 权威学术资源</span><span>✓ 13大学科覆盖</span><span>✓ 智能研究辅助</span></div></div>
      </section>
      <section class="reference-container reference-subjects" id="subject-entry"><div class="reference-title"><span>SUBJECT AREAS</span><h2>十三大学科 · 全部服务</h2><p>汇聚多学科资源，构建面向高校师生的知识服务入口</p></div><div class="reference-discipline-grid">${fallbackSubjects.map((subject, index) => `<a href="#/resources?subject=${encodeURIComponent(subject)}"><i>${fallbackIcons[index]}</i><b>${subject}</b></a>`).join("")}</div></section>
      <section class="reference-soft"><div class="reference-container reference-columns"><article class="reference-headline"><span class="reference-chip">最新动态</span><div class="reference-headline-art"><span>KNOWLEDGE<br>CONNECTS<br>THE FUTURE</span></div><h3>全球学术资源与AI知识服务融合发展报告发布</h3><p>关注高校图书馆智慧化升级与学科服务创新。</p><a href="#/frontier" class="reference-detail">查看详情 →</a></article><aside class="reference-quick"><div class="reference-panel-head"><h3>热门功能</h3><a href="#/help">更多服务 →</a></div>${fallbackQuickLinks.map(([icon, title, subtitle, route]) => `<a class="reference-quick-item" href="#${route}"><i>${icon}</i><span><b>${title}</b><small>${subtitle}</small></span><strong>›</strong></a>`).join("")}</aside></div></section>
      <section class="reference-container reference-review"><div class="reference-title"><span>USER REVIEWS</span><h2>用户评价</h2></div><div class="reference-review-card"><div class="reference-quote">“</div><p>知识资源检索和智能问答结合得很好，帮助我快速梳理了研究方向，节省了大量前期准备时间。</p><div class="reference-reviewer"><span>林</span><div><b>林同学</b><small>教育学 · 研究生</small></div></div></div></section>
    </div>
  </main>
  <footer class="bg-[#081a2d] text-[10px] text-slate-400"><div class="page-shell grid gap-10 py-11 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1.5fr]"><div><a href="#/" class="flex items-center gap-2 text-sm font-bold text-white"><span class="grid h-8 w-8 place-items-center rounded-full bg-brand-500">✦</span>学科智能体服务</a><p class="mt-4 max-w-xs leading-7">智联学科资源，赋能学术探索。</p></div><div class="flex flex-col gap-3"><b class="text-xs text-white">学科导航</b><a href="#/resources">学科资源</a><a href="#/journals">期刊导航</a><a href="#/frontier">前沿动态</a></div><div class="flex flex-col gap-3"><b class="text-xs text-white">支持服务</b><a href="#/chat">智能问答</a><a href="#/experts">专家咨询</a><a href="#/help">帮助中心</a></div><div class="flex flex-col gap-3"><b class="text-xs text-white">联系我们</b><span>高校图书馆 · 学科服务部</span><span>lib-service@university.edu.cn</span></div></div></footer>
`;

let html = fs.readFileSync(sourceHtmlPath, "utf8");
let inlinedJavascript = "";
fs.mkdirSync(previewDirectory, { recursive: true });

html = html.replace(/<link rel="stylesheet"[^>]*href="\.?\/([^"]+)"[^>]*>/g, (_, assetPath) => {
  const css = fs.readFileSync(path.join(distDirectory, assetPath), "utf8");
  return `<style>${css}</style>`;
});

html = html.replace(/<script type="module"[^>]*src="\.?\/([^"]+)"[^>]*><\/script>/g, (_, assetPath) => {
  inlinedJavascript = fs.readFileSync(path.join(distDirectory, assetPath), "utf8").replaceAll("</script>", "<\\/script>");
  return "";
});

if (!inlinedJavascript) {
  throw new Error("Built JavaScript entry was not found in dist/index.html");
}

html = html.replace('<div id="root"></div>', `<div id="root">${fallbackMarkup}</div>`);

// A classic inline script placed in <head> executes immediately under file://,
// before #root exists. Put it at the end of <body> so double-click opening works
// without a server and without relying on module/CORS behavior.
const recoveryBootstrap = `(()=>{const root=document.getElementById("root");const fallback=root.innerHTML;let restored=false;const restore=()=>{if(restored)return;restored=true;setTimeout(()=>{if(!root.children.length)root.innerHTML=fallback},0)};window.addEventListener("error",restore);window.addEventListener("unhandledrejection",restore)})();`;
html = html.replace("</body>", `<script>${recoveryBootstrap}${inlinedJavascript}</script>\n  </body>`);
html = html.replace(/[ \t]+$/gm, "");

fs.writeFileSync(outputHtmlPath, html);
fs.writeFileSync(freshOutputHtmlPath, html);
console.log(`Single-file build created: ${outputHtmlPath}`);
console.log(`Fresh direct-open copy created: ${freshOutputHtmlPath}`);
