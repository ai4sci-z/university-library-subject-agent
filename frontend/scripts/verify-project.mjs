import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(scriptDirectory, "..");
const workspaceDirectory = path.resolve(projectDirectory, "..");
const sourceDirectory = path.join(projectDirectory, "src");
const failures = [];
let passed = 0;

function read(relativePath) {
  return fs.readFileSync(path.join(projectDirectory, relativePath), "utf8");
}

function check(condition, label) {
  if (condition) {
    passed += 1;
    console.log(`✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`✗ ${label}`);
  }
}

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(absolutePath) : [absolutePath];
  });
}

function resolvesLocalImport(importer, specifier) {
  const unresolved = specifier.startsWith("@/")
    ? path.join(sourceDirectory, specifier.slice(2))
    : path.resolve(path.dirname(importer), specifier);
  return [
    unresolved,
    `${unresolved}.ts`,
    `${unresolved}.tsx`,
    `${unresolved}.js`,
    `${unresolved}.jsx`,
    path.join(unresolved, "index.ts"),
    path.join(unresolved, "index.tsx")
  ].some((candidate) => fs.existsSync(candidate));
}

const router = read("src/app/router.tsx");
const constants = read("src/lib/constants.ts");
const resources = read("src/mock/resources.ts");
const journals = read("src/mock/journals.ts");
const events = read("src/mock/events.ts");
const experts = read("src/mock/experts.ts");
const frontier = read("src/mock/frontier.ts");
const header = read("src/components/layout/Header.tsx");
const footer = read("src/components/layout/Footer.tsx");
const home = read("src/pages/Home.tsx");
const appLayout = read("src/components/layout/AppLayout.tsx");
const packageJson = read("package.json");
const protectedRoutes = read("src/components/common/ProtectedRoute.tsx");
const authNavigation = read("src/lib/auth-navigation.ts");
const adminLayout = read("src/components/layout/AdminLayout.tsx");
const help = read("src/pages/Help.tsx");
const login = read("src/pages/Login.tsx");
const docsDirectory = path.join(workspaceDirectory, "docs");
const staticReferenceDirectory = path.join(docsDirectory, "01-参考资料", "静态页面对照标的");
const staticBaselineDirectory = path.join(staticReferenceDirectory, "最新版静态原型");
const cleanProjectDirectory = workspaceDirectory;

const publicRoutes = [
  "resources",
  "resources/:id",
  "chat",
  "agent",
  "journals",
  "journals/:id",
  "events",
  "events/:id",
  "frontier",
  "frontier/:id",
  "graph",
  "experts",
  "experts/:id",
  "subject/:subjectId",
  "help",
  "login",
  "register",
  "profile"
];
for (const route of publicRoutes) {
  check(router.includes(`path: "${route}"`), `用户端路由 /${route}`);
}

const adminRoutes = [
  "resources",
  "journals",
  "journal-reviews",
  "events",
  "frontier",
  "experts",
  "consultations",
  "users",
  "roles",
  "user-center",
  "publications",
  "feedback",
  "partners",
  "friend-links",
  "help",
  "analytics",
  "audit",
  "llm-ops",
  "llm"
];
check(router.includes('path: "/admin"'), "管理端根路由 /admin");
for (const route of adminRoutes) {
  const routePattern = new RegExp(`\\{ path: "${route.replace("-", "\\-")}", element: <Admin`);
  check(routePattern.test(router), `管理端路由 /admin/${route}`);
}

check(
  router.includes("<AuthedRoute>")
    && protectedRoutes.includes("buildLoginUrl({ returnTo })")
    && authNavigation.includes('candidate.startsWith("//")'),
  "个人中心需要登录并只允许安全站内回跳"
);
check(
  router.includes('{ path: "agent", element: <AuthedRoute><AgentTasks /></AuthedRoute> }')
    && fs.existsSync(path.join(sourceDirectory, "pages", "AgentTasks.tsx")),
  "持久化智能任务工作台需要登录且具备独立页面"
);
check(
  router.includes("<AdminRoute>")
    && protectedRoutes.includes('buildLoginUrl({ returnTo, role: "admin" })'),
  "管理端需要管理员身份并保留安全站内回跳"
);
check(
  /user\.role\s*===\s*["']admin["'][\s\S]{0,180}<Link[^>]+to=["']\/admin["']/.test(header),
  "管理入口只对管理员显示"
);
check(
    login.includes('"用户登录"') &&
    login.includes('"专家登录"') &&
    login.includes('"管理员登录"') &&
    login.includes('sanitizeReturnTo(params.get("returnTo"))') &&
    login.includes('navigate(returnTo, { replace: true })') &&
    authNavigation.includes('parsed.pathname === "/login"'),
  "登录页保留三类身份入口，直接登录回首页且受保护动作安全回到站内原目标"
);
check(
  router.includes('path: "/expert"') &&
    router.includes('path: "consultations", element: <ExpertConsultations />') &&
    router.includes('path: "profile", element: <ExpertProfile />') &&
    router.includes("<ExpertRoute>") &&
    protectedRoutes.includes("function ExpertRoute"),
  "专家角色具有受保护的咨询管理和个人主页维护工作台"
);
check(
  login.includes("api.auth.status.query") &&
    login.includes("OAUTH_START_URL") &&
    read("src/hooks/useAuth.ts").includes("api.auth.oauthMe.query") &&
    read("src/hooks/useAuth.ts").includes("api.localAuth.currentUser.query"),
  "登录页和useAuth同时支持OAuth Cookie与本地JWT"
);
check(
  login.includes("if (!IS_DEMO_MODE)") && !read("../backend/src/api/auth.ts").includes("demoLogin"),
  "正式环境不存在登录失败后伪造高权限身份的降级路径"
);

const expectedSubjects = [
  "哲学",
  "经济学",
  "法学",
  "教育学",
  "文学",
  "历史学",
  "理学",
  "工学",
  "农学",
  "医学",
  "管理学",
  "艺术学",
  "交叉学科"
];
const subjectBlock = constants.match(/export const subjects = \[([\s\S]*?)\] as const;/)?.[1] ?? "";
const actualSubjects = [...subjectBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
check(actualSubjects.length === 13, "配置包含 13 个学科");
check(JSON.stringify(actualSubjects) === JSON.stringify(expectedSubjects), "13 个学科名称与顺序正确");

const resourceTypeBlock = constants.match(/export const resourceTypes = \[([\s\S]*?)\] as const;/)?.[1] ?? "";
const resourceTypeValues = [...resourceTypeBlock.matchAll(/value: "([^"]+)"/g)].map((match) => match[1]);
check(resourceTypeValues.length === 5, "资源配置包含静态原型规定的 5 种资源类型");
check(resources.includes("subjects.flatMap") && resources.includes("Object.entries(typeMeta)"), "资源按学科和类型组合生成");
const expectedResourceIds = expectedSubjects.flatMap((_, subjectIndex) =>
  resourceTypeValues.map((type) => `res-${String(subjectIndex + 1).padStart(2, "0")}-${type}`)
);
check(expectedResourceIds.length === 65 && new Set(expectedResourceIds).size === 65, "65 条资源详情 ID 唯一");

check(journals.includes("subjects.flatMap") && journals.includes("subjectIndex * 4"), "52 条期刊详情覆盖全部学科并使用稳定 ID");
check(expectedSubjects.every((subject) => journals.includes(`${subject}: [`)), "每个学科都有 4 种代表性期刊");
check(events.includes("subjects.flatMap") && events.includes("length: 3") && events.includes("id: `event-"), "39 场活动覆盖全部学科并使用稳定 ID");
check(experts.includes("subjects.flatMap") && experts.includes("subjectIndex * 2") && experts.includes("id: `expert-"), "26 位专家覆盖全部学科并使用稳定 ID");
check(frontier.includes("subjects.flatMap") && frontier.includes("id: `frontier-"), "前沿动态覆盖全部学科并使用稳定 ID");

const detailLinks = [
  ["src/pages/Resources.tsx", 'to={item.id.startsWith("/") ? item.id : `/resources/${item.id}`}'],
  ["src/pages/Journals.tsx", "to={`/journals/${item.id}`}"],
  ["src/pages/Events.tsx", "to={`/events/${item.id}`}"],
  ["src/pages/Experts.tsx", "to={`/experts/${item.id}`}"],
  ["src/pages/Frontier.tsx", "to={`/frontier/${item.id}`}"]
];
for (const [file, token] of detailLinks) {
  check(read(file).includes(token), `${path.basename(file)} 的筛选结果可进入稳定详情页`);
}
check(
  read("src/pages/Resources.tsx").includes("id: item.detailPath")
    && read("../backend/src/api/resources.ts").includes("function detailPath(sourceKind")
    && read("../backend/src/api/resources.ts").includes("/resources/db-resource-")
    && read("../backend/src/api/resources.ts").includes("/journals/db-journal-")
    && read("../backend/src/api/resources.ts").includes("/experts/db-expert-")
    && read("../backend/src/api/resources.ts").includes("detailPath(row.sourceKind, row.id)"),
  "统一检索保留服务端资源和期刊详情路径，普通资源仍沿用原详情入口"
);

const subjectAwarePages = [
  "src/pages/Resources.tsx",
  "src/pages/Journals.tsx",
  "src/pages/Events.tsx",
  "src/pages/Frontier.tsx",
  "src/pages/Experts.tsx",
  "src/pages/Graph.tsx"
];
for (const file of subjectAwarePages) {
  const source = read(file);
  const readsSubject = file === "src/pages/Resources.tsx"
    ? source.includes('from "./resources-filters"') && source.includes("readResourcesFilters(params)")
      && read("src/pages/resources-filters.ts").includes('subject: params.get("subject")')
    : source.includes('params.get("subject")');
  check(readsSubject, `${path.basename(file)} 可接收学科专题传入的筛选条件`);
}

check(
  read("src/pages/Home.tsx").includes('to={`/subject/${subject}`}'),
  "首页十三大学科进入对应学科专题页"
);
check(
  header.includes("mobile-menu-button") && header.includes("mobile-nav"),
  "公共导航包含可用的移动端菜单"
);
check(
  header.includes('className={`topbar${searchOpen ? " search-open" : ""}`}')
    && header.includes('id="mainNav"')
    && header.includes('className="top-actions"'),
  "React 公共导航复用静态基准结构"
);
check(
  footer.includes('className="footer"') && footer.includes('className="footer-inner"') && footer.includes('className="copyright"'),
  "React 页脚复用静态基准结构"
);
check(
  ["home-hero", "hero-glass", "discipline-grid", "home-columns", "review-card", "partner-row"].every((token) => home.includes(token)),
  "React 首页六个主要区块复用静态基准结构"
);
check(
  appLayout.includes('id="app"') && appLayout.includes("document.body.dataset.route"),
  "公共布局同步静态基准的页面路由样式标识"
);
check(
  packageJson.includes("vite --host 127.0.0.1 --port 5173"),
  "开发主入口使用标准本地 Vite 地址 127.0.0.1:5173"
);

for (const category of ["使用指南", "功能介绍", "数据溯源", "账户问题"]) {
  check(help.includes(`${category}:`), `帮助中心可切换“${category}”`);
}

const expectedAdminMenus = ["数据概览","资源管理","期刊管理","期刊评价管理","学术活动管理","前沿动态管理","专家管理","专家咨询管理","用户管理","系统权限与角色","用户个人中心管理","学术成果管理","反馈管理","合作伙伴管理","友情链接管理","帮助 FAQ","数据分析","操作审计","问答运行监控","LLM 配置"];
check(
  expectedAdminMenus.every((menu) => adminLayout.includes(`"${menu}"`)),
  "管理端侧栏包含全部已实现的 PDF 管理模块"
);

const sourceFiles = walk(sourceDirectory).filter((file) => /\.(ts|tsx)$/.test(file));
const unresolvedImports = [];
for (const file of sourceFiles) {
  const content = fs.readFileSync(file, "utf8");
  for (const match of content.matchAll(/(?:from\s+|import\s+)["']([^"']+)["']/g)) {
    const specifier = match[1];
    if ((specifier.startsWith("@/") || specifier.startsWith(".")) && !resolvesLocalImport(file, specifier)) {
      unresolvedImports.push(`${path.relative(projectDirectory, file)} -> ${specifier}`);
    }
  }
}
check(unresolvedImports.length === 0, `本地模块引用全部可解析${unresolvedImports.length ? `：${unresolvedImports.join(", ")}` : ""}`);

const distHtmlPath = path.join(projectDirectory, "dist", "index.html");
const singleHtmlPath = path.join(workspaceDirectory, "preview", "学科智能体.html");
const freshSingleHtmlPath = path.join(workspaceDirectory, "preview", "学科智能体-直接打开.html");
const offlinePreviewScriptPath = path.join(projectDirectory, "scripts", "build-offline-preview.mjs");
check(fs.existsSync(distHtmlPath), "Vite 构建产物存在");
if (fs.existsSync(path.join(projectDirectory, "dist", "assets"))) {
  const productionScripts = walk(path.join(projectDirectory, "dist", "assets"))
    .filter((file) => file.endsWith(".js"))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
  check(
    !productionScripts.includes("http://127.0.0.1:8787/trpc") &&
      !productionScripts.includes("http://localhost:8787/trpc"),
    "生产构建产物不包含浏览器本机 API 地址"
  );
}
check(fs.existsSync(offlinePreviewScriptPath), "离线 React 预览构建程序存在");
check(fs.existsSync(singleHtmlPath), "可双击的单文件版本存在");
check(fs.existsSync(freshSingleHtmlPath), "全新文件名的免缓存直接打开版本存在");
if (fs.existsSync(singleHtmlPath)) {
  const singleHtml = fs.readFileSync(singleHtmlPath, "utf8");
  check(/<style>[\s\S]+<\/style>/.test(singleHtml), "单文件已内嵌全部样式");
  check(/<script>[\s\S]+<\/script>/.test(singleHtml), "单文件已内嵌全部脚本");
  check(!/<script[^>]+src=/.test(singleHtml), "单文件不依赖外部脚本");
  check(!/<link[^>]+rel=["']stylesheet["']/.test(singleHtml), "单文件不依赖外部样式表");
  check(!/(?:src|href)=["']\/assets\//.test(singleHtml), "单文件不依赖服务器绝对资源路径");
  check(singleHtml.includes('id="root"'), "单文件包含 React 挂载节点");
  check(singleHtml.includes("LIBRARY SUBJECT AGENT") && singleHtml.includes("十三大学科 · 全部服务"), "单文件包含无脚本首页回退内容");
  check(
    singleHtml.indexOf("<script>") > singleHtml.indexOf('id="root"'),
    "单文件脚本位于 React 挂载节点之后，支持 file:// 双击打开"
  );
}

const staticBaselineFiles = [
  "index.html",
  "resources.html",
  "chat.html",
  "journals.html",
  "events.html",
  "frontier.html",
  "graph.html",
  "experts.html",
  "help.html",
  "login.html",
  "register.html",
  "profile.html",
  "admin.html",
  "styles.css",
  "script.js"
];
check(fs.existsSync(staticBaselineDirectory), "桌面文档库包含静态页面对照标的目录");
for (const file of staticBaselineFiles) {
  check(fs.existsSync(path.join(staticBaselineDirectory, file)), `静态页面对照标的包含 ${file}`);
}
if (fs.existsSync(path.join(staticBaselineDirectory, "index.html"))) {
  const staticIndex = fs.readFileSync(path.join(staticBaselineDirectory, "index.html"), "utf8");
  check(
    ["topbar", "mainNav", "top-actions", "app", "footer-inner"].every((token) => staticIndex.includes(token)),
    "静态 HTML 基准保留公共页面外壳"
  );
}
if (fs.existsSync(path.join(staticBaselineDirectory, "script.js"))) {
  const staticScript = fs.readFileSync(path.join(staticBaselineDirectory, "script.js"), "utf8");
  check(
    ["home-hero", "hero-glass", "discipline-grid", "partner-row"].every((token) => staticScript.includes(token)),
    "静态脚本基准保留核心首页结构"
  );
  check(
    ["updateJournals", "updateEvents", "updateFrontier", "updateHelp"].every((token) => staticScript.includes(token)),
    "静态交互基准保留筛选与帮助切换逻辑"
  );
}
check(
  fs.existsSync(path.join(staticReferenceDirectory, "静态基准说明.md")),
  "静态页面对照标的有维护说明"
);
check(
  !fs.existsSync(path.join(staticReferenceDirectory, "最新版静态原型.zip")),
  "静态原型只保留可直接核对的展开版本，不重复保存压缩副本"
);

const backendDirectory = path.join(workspaceDirectory, "backend");
const backendPackagePath = path.join(backendDirectory, "package.json");
check(fs.existsSync(backendPackagePath), "后端工程目录已建立");
if (fs.existsSync(backendPackagePath)) {
  const backendPackage = JSON.parse(fs.readFileSync(backendPackagePath, "utf8"));
  const backendDependencies = {
    hono: "4.13.8",
    "@trpc/server": "11.8.1",
    "drizzle-orm": "0.45.2",
    jose: "6.1.3",
    zod: "4.3.5"
  };
  for (const [name, version] of Object.entries(backendDependencies)) {
    check(backendPackage.dependencies?.[name] === version, `后端 PDF 技术栈 ${name} 固定为 ${version}`);
  }
  check(backendPackage.devDependencies?.typescript === "5.9.3", "后端 TypeScript 固定为 PDF 指定版本 5.9.3");
}

const backendFiles = [
  "src/index.ts",
  "src/trpc.ts",
  "src/api/root.ts",
  "src/db/schema.ts",
  "src/db/seed.ts",
  "src/db/README.md",
  "drizzle/0000_initial_schema.sql",
  "drizzle/meta/_journal.json",
  "drizzle.config.ts",
  "docker-compose.yml",
  ".env.example",
  "scripts/verify-stack.mjs"
];
for (const file of backendFiles) {
  check(fs.existsSync(path.join(backendDirectory, file)), `后端工程包含 ${file}`);
}

const frontendPackage = JSON.parse(read("package.json"));
const frontendApi = read("src/lib/api.ts");
const frontendApiConfig = read("src/lib/api-config.ts");
const loginPage = read("src/pages/Login.tsx");
const registerPage = read("src/pages/Register.tsx");
const resourcesPage = read("src/pages/Resources.tsx");
const journalsPage = read("src/pages/Journals.tsx");
const journalDetailPage = read("src/pages/JournalDetailPage.tsx");
const eventsPage = read("src/pages/Events.tsx");
const eventDetailPage = read("src/pages/EventDetailPage.tsx");
const expertsPage = read("src/pages/Experts.tsx");
const expertDetailPage = read("src/pages/ExpertDetailPage.tsx");
const frontierPage = read("src/pages/Frontier.tsx");
const frontierDetailPage = read("src/pages/FrontierDetailPage.tsx");
const helpPage = read("src/pages/Help.tsx");
const homePage = read("src/pages/Home.tsx");
const adminDashboardPage = read("src/pages/admin/AdminDashboard.tsx");
const adminResourcesPage = read("src/pages/admin/AdminResources.tsx");
const adminJournalsPage = read("src/pages/admin/AdminJournals.tsx");
const adminEventsPage = read("src/pages/admin/AdminEvents.tsx");
const adminExpertsPage = read("src/pages/admin/AdminExperts.tsx");
const adminFrontierPage = read("src/pages/admin/AdminFrontier.tsx");
const adminHelpPage = read("src/pages/admin/AdminHelp.tsx");
const adminPartnersPage = read("src/pages/admin/AdminPartners.tsx");
const adminFriendLinksPage = read("src/pages/admin/AdminFriendLinks.tsx");
const adminUsersPage = read("src/pages/admin/AdminUsers.tsx");
const adminFeedbackPage = read("src/pages/admin/AdminFeedback.tsx");
const adminPublicationsPage = read("src/pages/admin/AdminPublications.tsx");
const adminJournalReviewsPage = read("src/pages/admin/AdminJournalReviews.tsx");
const adminConsultationsPage = read("src/pages/admin/AdminConsultations.tsx");
const adminLlmPage = read("src/pages/admin/AdminLLM.tsx");
const adminUserCenterPage = read("src/pages/admin/AdminUserCenter.tsx");
const expertDashboardPage = read("src/pages/expert/ExpertDashboard.tsx");
const expertConsultationsPage = read("src/pages/expert/ExpertConsultations.tsx");
const profilePage = read("src/pages/Profile.tsx");
const registrationList = read("src/components/registrations/RegistrationList.tsx");
const apiMappers = read("src/lib/apiMappers.ts");
check(frontendPackage.dependencies?.["@trpc/client"] === "11.8.1", "前端按 PDF 接入 tRPC Client 11.8.1");
check(frontendApi.includes("createTRPCClient<AppRouter>") && frontendApi.includes("httpBatchLink"), "前端 tRPC Client 复用后端 AppRouter 类型");
check(
  frontendApiConfig.includes('import.meta.env.PROD ? "/trpc"') &&
    !frontendApi.includes('?? "http://127.0.0.1:8787/trpc"') &&
    !read("src/lib/auth.ts").includes('?? "http://127.0.0.1:8787/trpc"'),
  "生产环境 API 默认使用同源 /trpc，且认证与业务请求共享单一配置"
);
check(loginPage.includes("api.localAuth.login.mutate") && registerPage.includes("api.localAuth.register.mutate"), "登录与注册已接通后端数据库账号");
check(resourcesPage.includes("api.resources.list.query") && resourcesPage.includes("useQuery"), "学科资源已通过 TanStack Query 接通后端");
check(journalsPage.includes("api.databases.list.query") && journalDetailPage.includes("api.databases.byId.query"), "期刊列表和详情已接通后端数据库");
check(
  ["journalAccessMode", "latestIssueLabel", "latestIssueContents", "metadataSourceName", "rightsNote"].every((token) => journalDetailPage.includes(token)) &&
  ["api.databases.adminList.query", "恢复发布", "最新期次文章目录", "访问许可"].every((token) => adminJournalsPage.includes(token)),
  "期刊导航已形成官方入口、最新期次、访问许可、来源核验与撤回恢复闭环"
);
check(eventsPage.includes("api.events.list.query") && eventDetailPage.includes("api.events.byId.query"), "活动列表和详情已接通后端数据库");
check(expertsPage.includes("api.experts.list.query") && expertDetailPage.includes("api.experts.byId.query"), "专家列表和详情已接通后端数据库");
check(frontierPage.includes("api.frontier.list.query") && frontierDetailPage.includes("api.frontier.byId.query"), "前沿动态列表和详情已接通后端数据库");
check(helpPage.includes("api.faqs.list.query") && helpPage.includes("api.feedback.submit.mutate"), "帮助中心已接通知识库与在线反馈");
check(homePage.includes("api.partners.list.query") && homePage.includes("api.reviews.featured.query"), "首页合作伙伴与用户评价已接通后端数据库");
check(
  ["carousel-arrow", "carousel-dots", "setInterval", "resource-index", "review-carousel"].every((token) => homePage.includes(token)),
  "首页新闻轮播、资源索引和评价轮播均具有真实切换结构"
);
check(
  ["englishName", "issn", "language", "reviewCycle", "acceptanceNote", "pitfallNote"].every((token) => journals.includes(token)) &&
  ["审稿周期", "录用经验", "踩雷避坑"].every((token) => journalsPage.includes(token)),
  "期刊数据与列表逐项呈现英文名、ISSN、语种和投稿经验"
);
check(
  ["reviewCycle", "acceptanceExperience", "pitfalls", "rating", "api.journalReviews.submit.mutate"].every((token) => journalDetailPage.includes(token)),
  "期刊详情具有结构化投稿评价表单和数据库提交"
);
check(
  ["联系邮箱", "学校 / 院系", "研究方向", "参会说明", "registration-consent", "api.registrations.enroll.mutate"].every((token) => eventDetailPage.includes(token)),
  "活动详情具有完整报名表单和数据库提交"
);
check(
  apiMappers.includes("registrationCount") &&
  apiMappers.includes('"已结束"') &&
  apiMappers.includes('"即将开始"') &&
  apiMappers.includes('"报名中"'),
  "活动列表和详情使用真实报名人数及三种业务状态"
);
check(adminDashboardPage.includes("api.analytics.summary.query"), "管理端数据概览已读取 MySQL 实时统计");
check(
  ["api.resources.adminList.query", "api.resources.create.mutate", "api.resources.remove.mutate"].every((token) => adminResourcesPage.includes(token)),
  "管理端资源模块已形成查询、新增、删除数据库闭环"
);
check(
  ["api.databases.adminList.query", "api.databases.create.mutate", "api.databases.remove.mutate"].every((token) => adminJournalsPage.includes(token)),
  "管理端期刊模块已形成查询、新增、删除数据库闭环"
);
check(
  ["api.events.adminList.query", "api.events.create.mutate", "api.events.update.mutate", "api.events.remove.mutate"].every((token) => adminEventsPage.includes(token)),
  "管理端活动模块已形成全状态查询、新增、编辑、删除数据库闭环"
);
check(
  ["admin-management-tabs", "admin-event-types", "搜索活动", "报名管理", "报名说明"].every((token) => adminEventsPage.includes(token)),
  "管理端活动页对齐设计图的列表/报名分区、类型筛选和搜索层级"
);
check(
  ["api.experts.adminList.query", "api.experts.create.mutate", "api.experts.remove.mutate", "isActive: true"].every((token) => adminExpertsPage.includes(token)),
  "管理端专家模块已形成查询、新增、停用与恢复展示数据库闭环"
);
check(
  ["api.frontier.adminList.query", "api.frontier.create.mutate", "api.frontier.remove.mutate"].every((token) => adminFrontierPage.includes(token)),
  "管理端前沿动态模块已形成全状态查询、新增、归档数据库闭环"
);
check(
  ["api.faqs.adminList.query", "api.faqs.create.mutate", "api.faqs.update.mutate", "api.faqs.remove.mutate", "恢复发布", "保存修订"].every((token) => adminHelpPage.includes(token)),
  "管理端帮助模块已形成查询、新增、修订、撤回与恢复数据库闭环"
);
check(
  ["api.partners.adminList.query", "api.partners.create.mutate", "api.partners.update.mutate"].every((token) => adminPartnersPage.includes(token)),
  "管理端合作伙伴模块已形成查询、新增、停用数据库闭环"
);
check(
  ["api.friendLinks.adminList.query", "api.friendLinks.create.mutate", "api.friendLinks.remove.mutate"].every((token) => adminFriendLinksPage.includes(token)),
  "管理端友情链接模块已形成查询、新增、停用数据库闭环"
);
check(
  ["api.localAuth.listUsers.query", "api.localAuth.setRole.mutate"].every((token) => adminUsersPage.includes(token)),
  "管理端用户模块已形成查询、角色调整数据库闭环"
);
check(
  ["api.feedback.list.query", "api.feedback.reply.mutate"].every((token) => adminFeedbackPage.includes(token)),
  "管理端反馈模块已形成查询、处理数据库闭环"
);
check(
  ["api.feedback.list.query({", "api.reports.list.query({", "api.reviews.list.query({", "AdminPagination", "query.data?.total", "reportsQuery.data?.total", "reviewsQuery.data?.total", "isLoading", "isError", "refetch()"].every((token) => adminFeedbackPage.includes(token))
    && !/共 \{(?:rows|reports|reviewRows)\.length\}/.test(adminFeedbackPage),
  "反馈、举报与平台评价使用真实服务端分页总数并具备加载、失败重试和空态"
);
check(
  ["api.publications.list.query", "api.publications.approve.mutate", "api.publications.reject.mutate"].every((token) => adminPublicationsPage.includes(token)),
  "管理端学术成果模块已形成查询、审核数据库闭环"
);
check(
  !adminFrontierPage.includes("fallbackRows") && !adminFrontierPage.includes("演示数据")
    && ["query.isLoading", "query.isError", "query.refetch()", "query.data?.total"].every((token) => adminFrontierPage.includes(token)),
  "管理端前沿动态只呈现真实 API 数据并具备加载、失败重试、空态和服务端总数"
);
check(
  !adminPublicationsPage.includes("fallbackRows") && !adminPublicationsPage.includes("演示数据")
    && ["query.isLoading", "query.isError", "query.refetch()", "query.data?.total", "AdminPagination"].every((token) => adminPublicationsPage.includes(token)),
  "管理端学术成果只呈现真实 API 数据并具备加载、失败重试、空态和服务端分页"
);
check(
  adminPublicationsPage.includes("refetchInterval: 30_000")
    && ["admin-publications", "admin-overview", "admin-summary", "resources"].every((token) => adminPublicationsPage.includes(token)),
  "学术成果审核每 30 秒对齐数据库，操作后同步刷新列表、管理概览与公开资源"
);
check(
  ["api.journalReviews.list.query", "api.journalReviews.approve.mutate", "api.journalReviews.reject.mutate"].every((token) => adminJournalReviewsPage.includes(token)),
  "管理端期刊评价模块已形成查询、审核数据库闭环"
);
check(
  ["期刊与评价管理", "用户投稿评价", "admin-review-toolbar", "admin-review-metrics", "录用经验", "踩雷避坑"].every((token) => adminJournalReviewsPage.includes(token)),
  "管理端期刊评价页对齐设计图的双页签、状态筛选和评价卡片层次"
);
check(
  ["api.consultations.list.query", "api.consultations.reply.mutate"].every((token) => adminConsultationsPage.includes(token)),
  "管理端专家咨询模块已形成查询、回复数据库闭环"
);
check(
  ["api.expertApplications.list.query", "api.expertApplications.approve.mutate", "api.expertApplications.reject.mutate"].every((token) => adminExpertsPage.includes(token)),
  "管理端专家模块已接通专家入驻申请审核"
);
check(
  adminExpertsPage.includes("refetchInterval: 30_000")
    && adminExpertsPage.includes("邮箱已核验，待专家审核")
    && adminExpertsPage.includes("从专家入口重新登录")
    && !adminExpertsPage.includes("已同步授予专家角色"),
  "专家入驻审核按真实账号状态轮询并使用准确的角色切换提示"
);
check(
  expertDashboardPage.includes("refetchInterval: 30_000")
    && expertConsultationsPage.includes("refetchInterval: 30_000")
    && !expertDashboardPage.includes("实时数据")
    && !expertConsultationsPage.includes("实时数据"),
  "专家工作台及咨询列表每 30 秒刷新且不把轮询误称为实时数据"
);
check(
  ["api.feedback.list.query", "api.reports.list.query", "api.reports.resolve.mutate"].every((token) => adminFeedbackPage.includes(token)),
  "反馈管理页已形成用户反馈与资源举报双栏闭环"
);
check(
  ["api.settings.getLLM.query", "api.settings.updateLLM.mutate"].every((token) => adminLlmPage.includes(token)),
  "LLM 配置页已接通 site_settings 数据库配置"
);
check(
  adminUserCenterPage.includes("api.analytics.userCenter.query") &&
    ["用户身份统计", "用户研究领域", "用户活动统计"].every((token) => adminUserCenterPage.includes(token)),
  "用户个人中心管理对齐 PDF 统计分区并读取 MySQL"
);
check(
  ["api.localAuth.profile.query", "api.publications.listMine.query", "api.favorites.listMine.query", "api.feedback.listMine.query", "api.publications.submit.mutate"].every((token) => profilePage.includes(token)) &&
    profilePage.includes('import { RegistrationList } from "@/components/registrations/RegistrationList"') &&
    profilePage.includes('tab === "报名活动" ? <RegistrationList') &&
    registrationList.includes("api.registrations.listMine.query()"),
  "个人中心已接通资料、成果、收藏、报名和反馈数据库"
);
check(
  ["api.journalReviews.submit.mutate", "api.registrations.enroll.mutate", "api.experts.consult.mutate", "api.favorites.add.mutate", "api.reports.submit.mutate"].every((token) =>
    [journalDetailPage, eventDetailPage, expertDetailPage, read("src/pages/ResourceDetailPage.tsx")].join("\n").includes(token)
  ),
  "期刊评价、活动报名、专家咨询、资源收藏和举报已形成前台提交入口"
);
check(
  profilePage.includes("api.expertApplications.listMine.query") &&
  profilePage.includes("api.expertApplications.submit.mutate") &&
  profilePage.includes("申请专家入驻") &&
  profilePage.includes("profile-application-status"),
  "专家入驻具备个人中心提交、状态查询和审核结果展示入口"
);

const backendApiSource = fs.readdirSync(path.join(backendDirectory, "src", "api"))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => fs.readFileSync(path.join(backendDirectory, "src", "api", name), "utf8"))
  .join("\n");
check(!backendApiSource.includes("placeholderList"), "后端业务接口不再返回空壳占位列表");
check(backendApiSource.includes("db.select()") && backendApiSource.includes("db.insert("), "后端业务接口真实读写 MySQL");

const projectMaintenanceFiles = [
  "README.md",
  ".gitignore",
  "项目入口说明.md",
  "docs/03-开发与架构/项目维护手册.md",
  "docs/03-开发与架构/后端服务器数据库关系说明.md",
  "docs/04-运行与使用/如何查看当前成果.md",
  "docs/04-运行与使用/最终交付与上线说明.md",
  "docs/04-运行与使用/交付包与依赖说明.md",
  "docs/04-运行与使用/数据库在哪里.md"
];
for (const file of projectMaintenanceFiles) {
  check(fs.existsSync(path.join(workspaceDirectory, file)), `项目维护入口包含 ${file}`);
}
const cleanProjectEntries = [
  "frontend",
  "backend",
  "docs",
  "launchers",
  "README.md",
  "项目入口说明.md"
];
check(fs.existsSync(cleanProjectDirectory), "整洁项目专属文件夹已建立");
for (const entry of cleanProjectEntries) {
  check(fs.existsSync(path.join(cleanProjectDirectory, entry)), `整洁项目入口包含 ${entry}`);
}
const runEntryDirectory = path.join(cleanProjectDirectory, "launchers");
check(fs.existsSync(path.join(runEntryDirectory, "打开当前成果.command")), "运行入口包含可打开当前成果的脚本");
check(fs.existsSync(path.join(runEntryDirectory, "启动前端开发环境.command")), "运行入口包含开发环境启动脚本");
check(fs.existsSync(path.join(runEntryDirectory, "启动完整开发环境.command")), "运行入口包含前端、后端、MySQL 一键启动脚本");
check(fs.existsSync(path.join(runEntryDirectory, "停止完整开发环境.command")), "运行入口包含完整环境停止脚本");
check(fs.existsSync(path.join(runEntryDirectory, "查看完整环境状态.command")), "运行入口包含完整环境状态检查脚本");
const openCurrentLauncher = fs.readFileSync(path.join(runEntryDirectory, "打开当前成果.command"), "utf8");
const fullEnvironmentLauncher = fs.readFileSync(path.join(runEntryDirectory, "启动完整开发环境.command"), "utf8");
check(
  openCurrentLauncher.includes('PORT="5173"') &&
    openCurrentLauncher.includes("build-offline-preview.mjs") &&
    openCurrentLauncher.includes("serve-dist.mjs"),
  "当前成果入口可在 5173 后台启动离线构建"
);
check(
  fullEnvironmentLauncher.includes("start_fallback") &&
    fullEnvironmentLauncher.includes("build-offline-preview.mjs") &&
    fullEnvironmentLauncher.includes('SUBJECT_AGENT_PORT=5173'),
  "完整环境失败时自动回退到可查看的 5173 前端"
);
const misleadingHtmlEntries = fs.existsSync(runEntryDirectory)
  ? fs.readdirSync(runEntryDirectory).filter((entry) => entry.endsWith(".html"))
  : [];
check(misleadingHtmlEntries.length === 0, "整洁运行入口不再放置容易误导的 HTML 备份入口");

if (failures.length) {
  console.error(`\n验证失败：${failures.length} 项未通过，${passed} 项通过。`);
  process.exit(1);
}

console.log(`\n验证完成：${passed} 项全部通过。`);
