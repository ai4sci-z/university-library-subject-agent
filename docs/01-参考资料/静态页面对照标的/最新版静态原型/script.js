const navItems = [
  ["home", "首页"], ["resources", "学科资源"], ["chat", "智能问答"],
  ["journals", "期刊导航"], ["events", "学术活动"], ["frontier", "前沿动态"],
  ["graph", "知识图谱"], ["experts", "专家学者"], ["help", "帮助"]
];

const subjects = ["哲学","经济学","法学","教育学","文学","历史学","理学","工学","农学","医学","管理学","艺术学","交叉学科"];
const subjectIcons = ["◈","▥","⚖","⌁","文","史","∑","⚙","♧","✚","▤","◐","∞"];
const resourceData = [
  ["生成式人工智能赋能高校图书馆智慧服务研究", "王晓明 · 中国图书馆学报", "学术成果", "理学", "AI"],
  ["教育数字化转型：理论、政策与实践", "李文华 · 高等教育出版社", "教材资源", "教育学", "EDU"],
  ["城市韧性治理与公共政策创新", "周明远 · 公共管理研究", "学术著作", "管理学", "CITY"],
  ["数字人文研究方法导论", "陈思远 · 文学遗产", "网课视频", "文学", "DH"],
  ["交叉学科视域下的知识发现", "赵子涵 · 科学学研究", "前沿动态", "交叉学科", "X"],
  ["医学知识图谱构建与临床应用", "刘然 · 中华医学信息导报", "学术成果", "医学", "MED"]
];
resourceData.push(
  ["柏拉图《理想国》专题导读", "哲学学院课程组 · 通识核心课", "网课视频", "哲学", "PHI"],
  ["伦理学研究方法与案例库", "陈予安 · 哲学研究资料库", "学术著作", "哲学", "ETH"],
  ["宏观经济数据分析实训", "经管实验教学中心 · 计量经济学课程", "网课视频", "经济学", "ECO"],
  ["数字经济与平台治理研究报告", "中国社会科学院财经战略研究院", "前沿动态", "经济学", "DATA"],
  ["人工智能时代的算法规制", "刘明 · 法学评论", "学术成果", "法学", "LAW"],
  ["民法典案例研习资料包", "法学院案例教学中心", "教材资源", "法学", "CASE"],
  ["学习科学与教育智能化", "高等教育研究中心", "学术成果", "教育学", "LEARN"],
  ["中国现当代文学专题文献库", "中文系资料室", "学术著作", "文学", "LIT"],
  ["宋代社会史研究入门", "历史学院 · 史学方法课", "教材资源", "历史学", "HIS"],
  ["量子信息科学前沿讲座", "物理学院 · 前沿课程", "网课视频", "理学", "PHY"],
  ["新工科智能制造案例集", "工程训练中心", "教材资源", "工学", "ENG"],
  ["农业遥感与智慧种植数据集", "农学院实验站", "学术成果", "农学", "AGR"],
  ["循证医学文献检索指南", "医学图书馆 · 临床支持组", "教材资源", "医学", "EBM"],
  ["组织行为与创新管理案例库", "管理学院案例中心", "学术著作", "管理学", "MGT"],
  ["数字艺术与生成式设计作品库", "艺术学院新媒体实验室", "前沿动态", "艺术学", "ART"],
  ["AI for Science 交叉研究论文精选", "科研院 · 学科交叉办公室", "学术成果", "交叉学科", "AI4S"]
);

const app = document.querySelector("#app");
const nav = document.querySelector("#mainNav");
const pageFile = route => route === "home" ? "index.html" : `${route}.html`;
nav.innerHTML = navItems.map(([id,label]) => `<a href="${pageFile(id)}" data-route="${id}">${label}</a>`).join("");
function syncAuthHeader(){ const logged=localStorage.getItem("subjectAgentDemoAuth")==="1"; document.body.dataset.auth=logged?"true":"false"; }

const homePage = () => `
  <section class="home-hero">
    <div class="hero-collage" aria-hidden="true">
      <span class="tile t1"></span><span class="tile t2"></span><span class="tile t3"></span><span class="tile t4"></span>
      <span class="tile t5"></span><span class="tile t6"></span><span class="tile t7"></span><span class="tile t8"></span>
    </div>
    <div class="hero-glass">
      <span class="en-label">LIBRARY SUBJECT AGENT</span>
      <h1>智联学科资源<br><em>赋能学术探索</em></h1>
      <p>聚合高校图书馆优质学科资源，以人工智能连接知识与研究，<br>为高校师生提供一站式学术支持。</p>
      <div class="hero-buttons"><a class="btn primary" href="#/login">登录开始探索 →</a><a class="btn ghost" href="#subject-entry">以游客身份开始探索</a></div>
      <div class="hero-notes"><span>✓ 权威学术资源</span><span>✓ 13大学科覆盖</span><span>✓ 智能研究辅助</span></div>
    </div>
  </section>
  <section class="container home-subjects" id="subject-entry">
    <div class="section-title centered"><span>SUBJECT AREAS</span><h2>十三大学科 · 全部服务</h2><p>汇聚多学科资源，构建面向高校师生的知识服务入口</p></div>
    <div class="discipline-grid">${subjects.map((s,i)=>`<a href="#/resources?subject=${encodeURIComponent(s)}"><i>${subjectIcons[i]}</i><b>${s}</b></a>`).join("")}</div>
  </section>
  <section class="soft-section">
    <div class="container home-columns">
      <div class="headline-card"><span class="chip blue">最新动态</span><div class="headline-art"><span>KNOWLEDGE<br>CONNECTS<br>THE FUTURE</span></div><h3>全球学术资源与AI知识服务融合发展报告发布</h3><p>关注高校图书馆智慧化升级与学科服务创新。</p><button class="detail-link detail-btn" data-kind="frontier" data-title="全球学术资源与AI知识服务融合发展报告发布" data-sub="前沿动态 · 学科服务" data-desc="报告关注高校图书馆智慧化升级、学科服务创新、AI 辅助科研和知识资源整合趋势。">查看详情 →</button></div>
      <div class="quick-panel"><div class="panel-head"><h3>热门功能</h3><a href="#/help">更多服务 →</a></div>${[["◉","AI智能问答","研究问题即时解答","chat"],["▥","学科资源","多类型资源聚合检索","resources"],["◎","期刊导航","投稿与核心期刊指引","journals"],["♙","专家学者","连接学科领域专家","experts"]].map(x=>`<a class="quick-item" href="#/${x[3]}"><i>${x[0]}</i><span><b>${x[1]}</b><small>${x[2]}</small></span><strong>›</strong></a>`).join("")}</div>
    </div>
  </section>
  <section class="container review-section"><div class="section-title centered"><span>USER REVIEWS</span><h2>用户评价</h2></div><div class="review-card"><div class="quote">“</div><p>知识资源检索和智能问答结合得很好，帮助我快速梳理了研究方向，节省了大量前期准备时间。</p><div class="reviewer"><span class="person-avatar">林</span><div><b>林同学</b><small>教育学 · 研究生</small></div></div><div class="dots"><i></i><i class="active"></i><i></i></div></div></section>
  <section class="partners"><div class="container"><div class="section-title centered"><span>PARTNERS</span><h2>合作伙伴</h2></div><div class="partner-row">${[
    ["北京大学","https://commons.wikimedia.org/wiki/Special:FilePath/Peking%20University%20seal.svg"],
    ["清华大学","https://commons.wikimedia.org/wiki/Special:FilePath/Tsinghua%20University%20Logo.svg"],
    ["复旦大学","https://commons.wikimedia.org/wiki/Special:FilePath/Fudan%20University%20Logo.svg"],
    ["浙江大学","https://commons.wikimedia.org/wiki/Special:FilePath/Zhejiang%20University%20Logo.svg"],
    ["国家图书馆","https://commons.wikimedia.org/wiki/Special:FilePath/National%20Library%20of%20China%20logo.svg"],
    ["CALIS","https://www.calis.edu.cn/favicon.ico"]
  ].map(([name,logo])=>`<div class="partner-card"><img src="${logo}" alt="${name}标识" loading="lazy"><span>${name}</span></div>`).join("")}</div><p class="photo-credit">首页图片来自 <a href="https://unsplash.com" target="_blank" rel="noreferrer">Unsplash</a>；合作伙伴标识来自对应机构公开标识页或 Wikimedia Commons。</p></div></section>`;

const resourcePage = () => `
  <section class="page-banner dark-banner"><div class="container"><span>SUBJECT RESOURCES</span><h1>学科资源检索</h1><p>聚合论文、教材、学术著作、网课视频与前沿动态</p></div></section>
  <section class="container page-content"><div class="filter-box"><div class="search-row"><input id="resourceSearch" placeholder="搜索资源标题、作者或关键词"><button class="btn primary" id="resourceSearchBtn">搜索</button></div><div class="filter-line" data-filter="resourceType"><b>资源类型</b>${["全部类型","学术成果","教材资源","网课视频","前沿动态","学术著作"].map((x,i)=>`<button class="filter-pill ${i===0?"active":""}">${x}</button>`).join("")}</div><div class="filter-line" data-filter="resourceSubject"><b>学科领域</b>${["全部学科",...subjects].map((x,i)=>`<button class="filter-pill ${i===0?"active":""}">${x}</button>`).join("")}</div></div><div class="result-bar"><b id="resourceTitle">全部资源 · 全部学科</b><span id="resourceCount"></span></div><div class="resource-grid" id="resourceList"></div></section>`;

const chatPage = () => `
  <section class="chat-banner"><div class="container"><h1>你好，我是学科智能体小书</h1><p>支持综述辅助、选题研判、大纲梳理、文稿润色、格式校验与引注核查</p></div></section>
  <section class="container chat-page"><div class="assistant-tip"><span>✦</span><p>你好！我可以基于图书馆学科资源协助你的研究。请选择功能，或直接输入问题。</p></div><div class="tool-grid">${[["▤","综述辅助"],["♧","选题研判"],["☷","大纲梳理"],["✎","文稿润色"],["▣","格式校验"],["⌕","引注核查"]].map((x,i)=>`<button class="tool-card ${i===1?"selected":""}"><i>${x[0]}</i><b>${x[1]}</b></button>`).join("")}</div><div class="mode-tabs"><button class="active">通用版</button><button>学科专业版</button></div><div class="qa-columns"><div class="qa-panel"><div class="panel-head"><h3>常见问题</h3><button>换一批 ↻</button></div>${["如何快速确定论文选题？","文献综述应该如何组织？","怎样识别高质量学术文献？","论文大纲需要包含哪些部分？","如何规范参考文献格式？"].map(q=>`<button class="question-item">${q}<span>＋</span></button>`).join("")}</div><div class="qa-panel hot"><div class="panel-head"><h3>热门问题</h3><a href="#/frontier">查看更多</a></div>${["生成式AI如何改变学术研究？","数字人文有哪些常用研究方法？","国家社科基金选题趋势","如何评价期刊影响力？","交叉学科研究如何设计？"].map((q,i)=>`<button class="question-item"><i>${i+1}</i>${q}<span>›</span></button>`).join("")}</div></div><div class="chat-input"><button>＋</button><input id="chatInput" placeholder="请输入你的学术问题…"><label><input type="checkbox"> 联网搜索</label><button class="send-btn" id="sendQuestion">➤</button></div></section>`;

const journalData = {
  "哲学": [["Mind","牛津大学出版社","季刊","形而上学、心灵哲学、伦理学"],["Nous","Wiley","季刊","分析哲学、认识论、语言哲学"],["Journal of Philosophy","Journal of Philosophy Inc.","月刊","哲学综合研究"],["Philosophical Review","Duke University Press","季刊","哲学理论前沿"]],
  "经济学": [["Quarterly Journal of Economics","Oxford University Press","季刊","经济学综合顶刊"],["American Economic Review","American Economic Association","月刊","经济理论与实证研究"],["Econometrica","Econometric Society","双月刊","计量经济学与经济理论"],["Journal of Political Economy","University of Chicago Press","月刊","政治经济学与宏观微观理论"]],
  "法学": [["Harvard Law Review","Harvard Law Review Association","月刊","美国法学评论旗舰刊"],["Yale Law Journal","Yale Law Journal Company","8期/年","宪法、公共法与法理"],["Stanford Law Review","Stanford Law School","6期/年","科技法、公共政策与法学理论"],["Columbia Law Review","Columbia Law Review Association","8期/年","综合法学研究"]],
  "教育学": [["Review of Educational Research","AERA / SAGE","季刊","教育研究综述顶刊"],["American Educational Research Journal","AERA / SAGE","双月刊","教育实证与理论研究"],["Educational Researcher","AERA / SAGE","9期/年","教育研究重要发现"],["Educational Research Review","Elsevier","季刊","教育综述与元分析"]],
  "文学": [["PMLA","Modern Language Association","5期/年","文学与语言研究"],["New Literary History","Johns Hopkins University Press","季刊","文学理论与批评"],["Comparative Literature","Duke University Press","季刊","比较文学"],["Modern Language Quarterly","Duke University Press","季刊","文学史与文本研究"]],
  "历史学": [["American Historical Review","Oxford University Press","5期/年","历史学综合顶刊"],["Past & Present","Oxford University Press","季刊","社会史与全球史"],["Journal of Modern History","University of Chicago Press","季刊","近现代史"],["Comparative Studies in Society and History","Cambridge University Press","季刊","比较历史与社会科学"]],
  "理学": [["Nature","Springer Nature","周刊","自然科学综合顶刊"],["Science","AAAS","周刊","科学综合顶刊"],["Proceedings of the National Academy of Sciences","National Academy of Sciences","周刊","综合科学研究"],["Physical Review Letters","American Physical Society","周刊","物理学快报"]],
  "工学": [["IEEE Transactions on Pattern Analysis and Machine Intelligence","IEEE","月刊","计算机视觉与AI"],["IEEE Transactions on Industrial Electronics","IEEE","月刊","工业电子与控制"],["Advanced Engineering Materials","Wiley","月刊","工程材料"],["Nature Electronics","Springer Nature","月刊","电子工程前沿"]],
  "农学": [["Field Crops Research","Elsevier","月刊","作物科学"],["Agricultural Systems","Elsevier","月刊","农业系统与可持续发展"],["Theoretical and Applied Genetics","Springer Nature","月刊","作物遗传育种"],["Food Chemistry","Elsevier","半月刊","食品科学与农产品质量"]],
  "医学": [["New England Journal of Medicine","Massachusetts Medical Society","周刊","临床医学顶刊"],["The Lancet","Elsevier","周刊","医学综合顶刊"],["JAMA","American Medical Association","周刊","临床医学与卫生政策"],["BMJ","BMJ Publishing Group","周刊","循证医学与公共卫生"]],
  "管理学": [["Academy of Management Journal","Academy of Management","双月刊","管理学实证研究"],["Academy of Management Review","Academy of Management","季刊","管理理论综述"],["Management Science","INFORMS","月刊","管理科学与运筹"],["MIS Quarterly","MISQ","季刊","信息系统管理"]],
  "艺术学": [["The Art Bulletin","College Art Association","季刊","艺术史顶刊"],["October","MIT Press","季刊","现代艺术与批评理论"],["Journal of Aesthetics and Art Criticism","Oxford University Press","季刊","美学与艺术哲学"],["Design Issues","MIT Press","季刊","设计理论与设计史"]],
  "交叉学科": [["Nature","Springer Nature","周刊","跨学科科学综合"],["Science","AAAS","周刊","跨学科科学综合"],["PNAS","National Academy of Sciences","周刊","综合科学"],["PLOS ONE","Public Library of Science","连续出版","开放获取跨学科研究"]]
};
journalData["哲学"].push(["Ethics","University of Chicago Press","季刊","伦理学与政治哲学"],["Synthese","Springer Nature","月刊","逻辑、科学哲学与认识论"]);
journalData["经济学"].push(["Review of Economic Studies","Oxford University Press","季刊","经济理论与应用经济学"],["Journal of Finance","Wiley","双月刊","金融学顶级期刊"]);
journalData["法学"].push(["New York University Law Review","NYU School of Law","6期/年","法学综合评论"],["University of Pennsylvania Law Review","University of Pennsylvania","7期/年","法学理论与判例研究"]);
journalData["教育学"].push(["Computers & Education","Elsevier","月刊","教育技术与学习科学"],["Teaching and Teacher Education","Elsevier","月刊","教师教育与教学研究"]);
journalData["文学"].push(["Critical Inquiry","University of Chicago Press","季刊","文学理论、文化批评"],["ELH","Johns Hopkins University Press","季刊","英语文学史"]);
journalData["历史学"].push(["Journal of Asian Studies","Cambridge University Press","季刊","亚洲史与区域研究"],["History and Theory","Wiley","季刊","史学理论"]);
journalData["理学"].push(["Cell","Cell Press","双周刊","生命科学综合顶刊"],["Journal of the American Chemical Society","ACS","周刊","化学综合研究"]);
journalData["工学"].push(["IEEE Transactions on Neural Networks and Learning Systems","IEEE","月刊","机器学习与智能系统"],["Nature Machine Intelligence","Springer Nature","月刊","人工智能与工程前沿"]);
journalData["农学"].push(["Agronomy for Sustainable Development","Springer Nature","季刊","可持续农业"],["Plant Biotechnology Journal","Wiley","月刊","植物生物技术"]);
journalData["医学"].push(["Nature Medicine","Springer Nature","月刊","转化医学"],["Annals of Internal Medicine","ACP","半月刊","内科学与循证医学"]);
journalData["管理学"].push(["Strategic Management Journal","Wiley","月刊","战略管理"],["Journal of Marketing","American Marketing Association","双月刊","营销管理"]);
journalData["艺术学"].push(["Leonardo","MIT Press","双月刊","艺术、科学与技术"],["Journal of Design History","Oxford University Press","季刊","设计史与视觉文化"]);
journalData["交叉学科"].push(["Nature Human Behaviour","Springer Nature","月刊","行为科学交叉研究"],["Science Advances","AAAS","连续出版","开放获取跨学科研究"]);
const eventData = [
  ["2026高校图书馆智慧服务创新论坛","学术论坛","管理学","07月26日","北京 · 国际会议中心",82],["全国大学生数字人文创新竞赛","学术竞赛","文学","08月12日","线上 + 上海决赛",119],["生成式AI与科研诚信学术沙龙","学术沙龙","交叉学科","08月18日","图书馆报告厅",156],["跨学科研究方法暑期工作坊","工作坊","交叉学科","08月23日","大学城校区",74],["数字经济与平台治理国际会议","学术会议","经济学","09月05日","上海 · 经管学院",203],["法治中国与数字社会研讨会","研讨会","法学","09月12日","法学院模拟法庭",96],["医学AI辅助诊断前沿论坛","学术论坛","医学","09月19日","附属医院学术厅",141],["智慧农业与粮食安全工作坊","工作坊","农学","09月25日","农学院实验中心",68],["新工科创新实践竞赛","学术竞赛","工学","10月10日","工程训练中心",188],["艺术科技融合学术沙龙","学术沙龙","艺术学","10月18日","艺术学院展厅",57]
];
eventData.push(
  ["康德哲学与现代性问题青年会议","学术会议","哲学","08月30日","哲学学院报告厅",64],
  ["教育测量与学习分析工作坊","工作坊","教育学","09月08日","教师发展中心",91],
  ["历史文献数字化整理研讨会","研讨会","历史学","09月16日","古籍整理中心",73],
  ["数学建模与复杂系统竞赛","学术竞赛","理学","09月22日","线上初赛",212],
  ["文学经典重读与数字人文论坛","学术论坛","文学","10月06日","文学院会议室",88],
  ["医学文献循证评价训练营","工作坊","医学","10月15日","医学图书馆",110],
  ["生成式设计与艺术教育论坛","学术论坛","艺术学","10月22日","美术馆多功能厅",69],
  ["涉外法治人才培养沙龙","学术沙龙","法学","10月28日","法学院咖啡厅",52]
);
const frontierData = [
  ["2026全球人工智能治理大会发布重要成果","学术会议","交叉学科","GOVERNANCE","关注AI治理、学术伦理与科研规范的最新框架。"],["Nature发布2026年度值得关注的科学趋势","前沿趋势","理学","NATURE","梳理基础科学、AI for Science与交叉研究趋势。"],["量子计算与新材料交叉研究取得突破","行业新闻","理学","QUANTUM","量子算法与材料模拟正在加速融合。"],["高校数字化学习环境建设新标准发布","行业标准","教育学","STANDARD","聚焦教育数字化基础设施与学习分析规范。"],["全球开放科学发展年度报告","研究报告","管理学","OPEN SCIENCE","关注开放获取、数据共享与科研评价改革。"],["AI for Science研究范式加速形成","前沿趋势","交叉学科","AI4S","机器学习正在改变科学发现流程。"],["脑机接口临床转化白皮书发布","研究报告","医学","BCI","总结脑机接口在康复医学和神经科学中的应用。"],["数字法治与算法监管国际研讨会召开","学术会议","法学","LAWTECH","聚焦算法透明度、平台责任与数据合规。"],["全球粮食系统韧性指数更新","研究报告","农学","AGRI","从气候、供应链与技术采用角度评估农业韧性。"],["生成式设计推动艺术教育变革","行业新闻","艺术学","DESIGN AI","艺术创作、设计教育与版权伦理出现新议题。"]
];
frontierData.push(
  ["大模型伦理评估框架进入跨学科讨论阶段","前沿趋势","哲学","ETHICS AI","围绕责任、透明度与价值对齐形成新的研究议题。"],
  ["平台经济反垄断研究报告发布","研究报告","经济学","PLATFORM","聚焦数据要素、平台治理与市场结构变化。"],
  ["比较文学研究中的计算方法升温","前沿趋势","文学","DH LIT","文本挖掘与知识图谱正在进入文学研究流程。"],
  ["东亚区域史研究新数据库开放试用","行业新闻","历史学","HISTORY DB","古籍、档案与地理信息的整合检索能力增强。"],
  ["智能制造标准体系更新征求意见","行业标准","工学","INDUSTRY 4.0","关注工业数据互联、数字孪生与可靠性测试。"],
  ["智慧农业传感网络白皮书发布","研究报告","农学","SMART AGRI","从土壤监测、作物模型到农机协同形成系统方案。"],
  ["组织韧性与AI协同管理成为热点","前沿趋势","管理学","ORG AI","企业管理研究开始关注人机协同决策。"],
  ["博物馆数字策展行业指南发布","行业标准","艺术学","MUSEUM","数字展陈、版权授权和沉浸式体验标准逐渐清晰。"]
);
const journalCard = j => `<article><div class="journal-logo">${j[0].slice(0,1)}</div><div class="journal-main"><div><h3>${j[0]}</h3><small>${j[1]}</small></div><p><span>出版周期：${j[2]}</span><span>方向：${j[3]}</span></p><div><span class="chip orange">顶级/代表性期刊</span><span class="chip purple">投稿信息</span><span class="chip red">影响力高</span></div></div><button class="outline-btn detail-btn" data-kind="journal" data-title="${j[0]}" data-sub="${j[1]}" data-desc="${j[3]}">查看详情</button></article>`;
const eventCard = (e,i) => `<article><div class="event-image event-${i%4}"><span>${e[1]}</span></div><div class="event-main"><div><span class="chip blue">报名中</span><span class="chip">${e[1]}</span><span class="chip green">${e[2]}</span></div><h3>${e[0]}</h3><p>围绕${e[2]}前沿议题展开主题报告、圆桌交流与实践分享，面向全校师生开放。</p><div class="event-meta"><span>◷ ${e[3]}</span><span>⌖ ${e[4]}</span><span>♙ 已报名 ${e[5]} 人</span></div></div><button class="outline-btn event-detail" data-title="${e[0]}" data-type="${e[1]}" data-subject="${e[2]}" data-date="${e[3]}" data-place="${e[4]}" data-count="${e[5]}">查看详情</button><button class="btn primary enroll" data-title="${e[0]}">立即报名</button></article>`;
const frontierCard = (n,i) => `<article><div class="frontier-image fi-${i%6}"><span>${n[3]}</span><i>HOT</i></div><div><span class="chip blue">${n[1]}</span><span class="chip">${n[2]}</span><h3>${n[0]}</h3><p>${n[4]}</p><small>2026-07-${String(20-i).padStart(2,"0")} · 学术前沿编辑部</small><button class="detail-link detail-btn" data-kind="frontier" data-title="${n[0]}" data-sub="${n[1]} · ${n[2]}" data-desc="${n[4]}">阅读详情 →</button></div></article>`;
const journalsPage = () => `<section class="simple-hero"><div class="container"><span>JOURNAL NAVIGATION</span><h1>期刊导航</h1><p>定位投稿方向，了解核心期刊信息与投稿经验</p><div class="hero-search"><input placeholder="搜索期刊名称或 ISSN"><button>搜索</button></div></div></section><section class="container page-content"><div class="subject-tabs" id="journalSubjectTabs">${subjects.map((x,i)=>`<button data-subject="${x}" class="${i===0?"active":""}">${x}</button>`).join("")}</div><div class="result-bar"><b id="journalTitle">哲学 · 顶级/代表性期刊</b><span id="journalCount">共收录 4 种</span></div><div class="journal-list" id="journalList"></div></section>`;
const eventsPage = () => `<section class="simple-hero"><div class="container"><span>ACADEMIC EVENTS</span><h1>学术活动报名</h1><p>汇聚学术会议、竞赛、沙龙、论坛与研讨会</p></div></section><section class="container page-content"><div class="filter-box compact events-filter"><div class="filter-line" data-filter="eventType"><b>活动类型</b>${["全部活动","学术会议","学术竞赛","学术沙龙","学术论坛","研讨会","工作坊"].map((x,i)=>`<button class="filter-pill ${i===0?"active":""}">${x}</button>`).join("")}</div><div class="filter-line" data-filter="eventSubject"><b>学科领域</b>${["全部学科",...subjects].map((x,i)=>`<button class="filter-pill ${i===0?"active":""}">${x}</button>`).join("")}</div></div><div class="result-bar"><b id="eventTitle">全部活动</b><span id="eventCount"></span></div><div class="event-list" id="eventList"></div></section>`;
const frontierPage = () => `<section class="page-banner frontier-banner"><div class="container"><span>ACADEMIC FRONTIER</span><h1>学科前沿动态</h1><p>追踪最新会议、研究报告、行业新闻与标准趋势</p></div></section><section class="container page-content"><div class="filter-box compact frontier-filter"><div class="filter-line" data-filter="frontierType"><b>动态类型</b>${["全部","学术会议","研究报告","行业新闻","行业标准","前沿趋势"].map((x,i)=>`<button class="filter-pill ${i===0?"active":""}">${x}</button>`).join("")}</div><div class="filter-line" data-filter="frontierSubject"><b>学科领域</b>${["全部学科",...subjects].map((x,i)=>`<button class="filter-pill ${i===0?"active":""}">${x}</button>`).join("")}</div></div><div class="result-bar"><b id="frontierTitle">全部前沿动态</b><span id="frontierCount"></span></div><div class="frontier-grid" id="frontierList"></div></section>`;

const graphPage = () => `<section class="graph-page"><aside class="graph-sidebar"><h3>知识图谱</h3><label>学科领域<select><option>全部学科</option>${subjects.map(s=>`<option>${s}</option>`).join("")}</select></label><label>关联深度<input type="range" min="1" max="5" value="3"></label><label>节点规模<input type="range" min="10" max="100" value="62"></label><button class="btn primary" id="refreshGraph">重新生成图谱</button><div class="legend"><b>图例</b>${["核心概念","研究方法","代表人物","重要成果","关联领域"].map((x,i)=>`<span><i class="lg-${i}"></i>${x}</span>`).join("")}</div></aside><section class="graph-canvas"><div class="graph-toolbar"><span>知识图谱 / 人工智能与图书馆服务</span><div><button>−</button><button>＋</button><button>↺</button></div></div><svg viewBox="0 0 1000 650" class="knowledge-svg"><g class="edges">${[[500,325,350,185],[500,325,680,170],[500,325,755,380],[500,325,545,540],[500,325,270,470],[350,185,180,110],[350,185,220,270],[680,170,840,90],[680,170,825,245],[755,380,900,430],[545,540,700,580],[270,470,120,520],[270,470,170,360]].map(v=>`<line x1="${v[0]}" y1="${v[1]}" x2="${v[2]}" y2="${v[3]}"/>`).join("")}</g><g class="nodes"><g transform="translate(500 325)" class="core"><circle r="68"/><text>学科智能体</text></g>${[[350,185,"知识检索","method"],[680,170,"大语言模型","concept"],[755,380,"学术资源","result"],[545,540,"专家服务","person"],[270,470,"智慧图书馆","field"],[180,110,"向量数据库","concept"],[220,270,"语义检索","method"],[840,90,"RAG","method"],[825,245,"提示工程","method"],[900,430,"核心期刊","result"],[700,580,"学科馆员","person"],[120,520,"数字人文","field"],[170,360,"知识图谱","concept"]].map(n=>`<g transform="translate(${n[0]} ${n[1]})" class="${n[3]}"><circle r="${n[2].length>5?34:29}"/><text>${n[2]}</text></g>`).join("")}</g></svg></section><aside class="graph-detail"><h3>节点详情</h3><div class="node-preview">AI</div><h4>学科智能体</h4><p>融合学科知识、图书馆资源与大语言模型能力的智能研究助手。</p><b>相关资源</b><a href="#/resources">学科智能体研究综述</a><a href="#/resources">高校智慧图书馆建设指南</a></aside></section>`;

const expertsPage = () => `<section class="simple-hero"><div class="container"><span>EXPERTS</span><h1>专家学者</h1><p>汇聚各学科领域专家，连接学术指导与研究合作</p></div></section><section class="container page-content"><div class="subject-tabs expert-tabs">${["全部学科",...subjects].map((x,i)=>`<button class="${i===0?"active":""}">${x}</button>`).join("")}</div><div class="expert-grid">${[["张立群","教授 · 博士生导师","北京大学","人工智能、知识图谱、数字人文",82],["吴志强","研究馆员","国家图书馆","智慧图书馆、学科服务、开放科学",63],["徐明华","教授","复旦大学","高等教育、教育数字化",56],["郭晓云","主任医师 · 教授","协和医学院","循证医学、医学信息学",59],["周子恒","教授","中国人民大学","公共政策、数字治理",74],["沈若兰","教授","浙江大学","农业经济、乡村振兴",68]].map((e,i)=>`<article class="expert-card"><div class="expert-top"><div class="expert-photo ep-${i}">${e[0].slice(-1)}</div><div><h3>${e[0]} <span>◆</span></h3><p>${e[1]}</p><small>${e[2]}</small></div><strong>${e[4]}<small>影响力</small></strong></div><p class="research">${e[3]}</p><div class="expert-stats"><span>论文 ${32+i*7}</span><span>项目 ${5+i}</span><span>咨询 ${18+i*4}</span></div><div class="expert-actions"><button class="outline-btn expert-detail" data-expert="${e[0]}">查看学术成果</button><button class="btn primary consult" data-expert="${e[0]}">AI咨询</button></div></article>`).join("")}</div></section>`;

const helpData = {
  "使用指南": {
    icon:"01", intro:"从首页进入资源检索、智能问答、期刊导航、学术活动等栏目；游客可浏览公开内容，登录后可收藏、报名和发起咨询。",
    questions:[
      ["如何开始使用学科智能体？","先从首页选择功能入口；若只是浏览资源可用游客身份，若要收藏、报名、咨询专家，则需要登录。"],
      ["如何检索并筛选学科资源？","进入学科资源页，先选资源类型，再选学科领域，也可以输入标题、作者或关键词进行二次筛选。"],
      ["智能问答是否会提供引用来源？","正式开发阶段应接入图书馆数据库和知识库，回答下方展示引用文献、来源链接和可信度说明。"],
      ["怎样报名学术活动？","进入学术活动页，按活动类型和学科筛选，点击立即报名；后端阶段会接入表单、审核和通知。"]
    ]
  },
  "功能介绍": {
    icon:"02", intro:"平台核心功能包括学科资源聚合、智能问答、期刊投稿导航、活动报名、前沿动态、知识图谱和专家咨询。",
    questions:[
      ["学科资源模块做什么？","聚合论文、教材、著作、视频课程和前沿动态，并支持按学科、类型、关键词筛选。"],
      ["期刊导航模块做什么？","帮助用户了解不同学科的顶级/代表性期刊、出版机构、出版周期、研究方向和投稿辅助信息。"],
      ["知识图谱有什么用？","把概念、人物、论文、期刊、机构和研究方向连接起来，帮助用户从一个主题扩展到相关知识网络。"],
      ["专家学者模块如何使用？","用户可查看专家方向、成果和影响力，并在登录后发起咨询或合作意向。"]
    ]
  },
  "数据溯源": {
    icon:"03", intro:"正式系统建议接入学校图书馆馆藏、知网/万方/维普、Web of Science、Scopus、JCR、Crossref、OpenAlex 等来源。",
    questions:[
      ["期刊排名数据来自哪里？","静态原型使用代表性样例；正式系统可对接 JCR、Scimago、CSSCI、CSCD、学校重点期刊目录等。"],
      ["资源详情如何保证可信？","每条资源应保留来源数据库、DOI/ISBN、作者机构、发布时间、访问链接和更新时间。"],
      ["前沿动态如何更新？","可配置会议官网、出版社新闻、学会公告、行业标准平台和学术数据库的定时采集。"],
      ["智能回答能否追溯？","可以。正式阶段应采用检索增强生成，并展示引用片段、原文链接和生成时间。"]
    ]
  },
  "账户问题": {
    icon:"04", intro:"账号体系用于区分学生、教师、专家和管理员权限；不同角色看到的收藏、报名、咨询和管理入口不同。",
    questions:[
      ["为什么要登录？","登录后才能保存收藏、记录问答历史、报名活动、向专家咨询，并获得个性化推荐。"],
      ["忘记密码怎么办？","正式系统应提供邮箱/手机号验证码重置，也可通过学校统一身份认证找回。"],
      ["专家账号如何开通？","由管理员审核专家身份、所属机构、研究方向和成果信息后开通专家服务权限。"],
      ["管理员能管理哪些内容？","管理员可维护资源、活动、期刊目录、专家资料、用户反馈和数据采集任务。"]
    ]
  }
};
const helpPage = () => `<section class="container help-page"><div class="help-head"><div><span>HELP CENTER</span><h1>帮助中心</h1><p>查找使用指南、功能介绍与常见问题</p></div><div class="hero-search"><input id="helpSearch" placeholder="搜索帮助内容"><button id="helpSearchBtn">搜索</button></div></div><div class="help-layout"><aside id="helpTabs">${Object.keys(helpData).map((x,i)=>`<button data-help="${x}" class="${i===0?"active":""}">${["◉","▦","⌕","♙"][i]} ${x}</button>`).join("")}</aside><section class="faq-panel" id="helpPanel"></section></div></section>`;

const loginPage = () => `<section class="auth-page"><div class="auth-card"><a class="logo auth-logo" href="#/home"><span>✦</span><b>学科智能体服务</b></a><h1>欢迎回来</h1><p>选择身份后登录，继续探索学科知识服务</p><div class="role-tabs"><button class="active">用户登录</button><button>专家登录</button><button>智能人员</button></div><label>用户名<input placeholder="学生/教师/专家账号"></label><label>密码<input type="password" placeholder="输入密码"></label><div class="auth-options"><label><input type="checkbox"> 记住我</label><a href="#/help">忘记密码？</a></div><button class="btn primary full" id="loginSubmit">用户登录</button><p class="auth-switch">没有账号？<a href="#/register">立即注册</a></p></div></section>`;
const registerPage = () => `<section class="auth-page register-page"><div class="auth-card"><a class="logo auth-logo" href="#/home"><span>✦</span><b>学科智能体服务</b></a><h1>注册账号</h1><p>填写个人信息，开启学术探索之旅</p>${[["姓名","您的真实姓名"],["所属院校","如：北京大学"],["身份","学生/教师/专家"],["研究方向","如：深度学习、自然语言处理"],["手机号","11位手机号"],["邮箱地址","用于登录和通知"],["设置密码","至少6位字符"],["确认密码","再次输入密码"]].map(x=>`<label>${x[0]}<input ${x[0].includes("密码")?'type="password"':''} placeholder="${x[1]}"></label>`).join("")}<button class="btn primary full" id="registerSubmit">注册并登录</button><p class="auth-switch">已有账号？<a href="#/login">返回登录</a></p></div></section>`;
const profileData = {
  "个人信息":[["用户ID","1"],["用户名","1"],["邮箱","user1@university.edu.cn"],["身份","普通用户"],["所属学院","未填写"],["专业领域","未填写"],["年级","未填写"],["研究方向","未填写"]],
  "学术成果":[["成果标题","生成式AI辅助学科服务综述"],["成果类型","课程论文"],["提交时间","2026/07/18"],["审核状态","待完善"]],
  "浏览记录":[["最近浏览","期刊导航 · 哲学研究"],["最近浏览","专家学者 · 袁立群"],["最近浏览","学术活动 · 智慧城市峰会"],["记录来源","前台访问行为"]],
  "收藏资源":[["收藏资源","生成式人工智能赋能高校图书馆智慧服务研究"],["收藏资源","循证医学文献检索指南"],["收藏时间","2026/07/21"],["同步位置","管理端用户个人中心管理"]],
  "报名活动":[["活动名称","生成式AI与科研诚信学术沙龙"],["报名状态","待审核"],["报名时间","2026/07/21"],["审核入口","管理端 · 学术活动管理"]],
  "反馈记录":[["反馈主题","希望增加更多真实期刊数据"],["处理状态","已受理"],["提交时间","2026/07/20"],["处理入口","管理端 · 用户反馈"]]
};
const profilePage = () => `<section class="profile-page"><div class="container"><div class="profile-card"><div class="big-avatar">1</div><div><h2>用户1 <span>学术用户</span></h2><p>已绑定邮箱 · 未设置学校 · 未设置专业</p></div><button class="outline-btn">编辑信息</button></div><div class="profile-tabs" id="profileTabs">${Object.keys(profileData).map((x,i)=>`<button class="${i===0?"active":""}" data-profile="${x}">${x}</button>`).join("")}</div><div class="profile-content" id="profileContent"></div></div></section>`;
const adminModules = [
  ["资源管理","论文、教材、视频、著作、前沿动态入库审核","待审 18","今日新增 26"],
  ["期刊管理","期刊目录、投稿指南、分区、影响力指标维护","待补全 42","核心刊 186"],
  ["活动管理","会议、竞赛、沙龙、研讨会发布与报名审核","报名 936","待审核 64"],
  ["专家管理","专家资料、研究方向、咨询排班与身份认证","专家 128","待认证 9"],
  ["用户管理","学生、教师、专家、管理员角色与权限配置","用户 8420","活跃 1368"],
  ["问答管理","问答记录、引用来源、敏感问题和满意度监控","问答 2.6万","低分 37"],
  ["数据源管理","馆藏库、学术数据库、开放数据源与采集任务","数据源 16","异常 2"],
  ["系统配置","栏目、轮播、公告、权限、日志和审计设置","日志 1.2万","告警 3"]
];
const adminMenus = ["数据概览","资源管理","期刊管理","期刊评价管理","学术活动管理","专家管理","专家咨询管理","用户管理","系统权限与角色","用户个人中心管理"];
const adminRows = {
  "资源管理":[["单细胞测序数据分析方法","教材资源","医学","已发布","编辑 删除"],["教育公平的实证研究","学术成果","教育学","待审核","审核 编辑"],["城市群协同发展的制度创新","学术成果","管理学","已发布","编辑 删除"],["公共政策评估方法论","教材资源","法学","草稿","编辑 删除"]],
  "期刊管理":[["哲学研究","哲学","CSSCI / 北大核心","已收录","编辑 删除"],["经济研究","经济学","CSSCI / 权威期刊","已收录","编辑 删除"],["中国法学","法学","CSSCI / 权威期刊","已收录","编辑 删除"],["教育研究","教育学","CSSCI / 核心期刊","待补全","补全 编辑"]],
  "期刊评价管理":[["哲学研究","投稿周期 5个月","匿名评价","待审核","通过 拒绝"],["经济研究","投稿周期 3个月","审稿严格","待审核","通过 拒绝"],["计算机学报","投稿周期 6个月","流程透明","已通过","查看"]],
  "学术活动管理":[["智慧城市建设与治理峰会","学术会议","已结束","1000人","编辑 删除"],["全国数字人文创新竞赛","学术竞赛","报名中","119人","编辑 删除"],["生成式AI科研诚信沙龙","学术沙龙","报名中","156人","编辑 删除"]],
  "专家管理":[["袁立群","中国人民大学","哲学 / 伦理学","已认证","编辑 删除"],["朱志远","中科院地理科学与资源研究所","地理信息","已认证","编辑 删除"],["徐明华","北京大学教育学院","教育数字化","待认证","审核 编辑"]],
  "专家咨询管理":[["论文投稿咨询","袁立群","已回复","评分 5","查看"],["研究方法咨询","郭晓云","待回复","超时 2h","提醒"],["学术规划咨询","徐明华","已回复","评分 4","查看"]],
  "用户管理":[["用户1","学生","普通用户","正常","编辑 禁用"],["王老师","教师","认证用户","正常","编辑 禁用"],["张专家","专家","专家用户","待审核","审核 编辑"],["管理员A","管理员","系统管理员","正常","编辑"]],
  "系统权限与角色":[["资源管理权限","管理员 / 学科馆员","可编辑资源","启用","配置"],["用户审核权限","超级管理员","用户信息管理","启用","配置"],["活动管理权限","活动管理员","活动发布与报名审核","启用","配置"],["专家审核权限","专家管理员","专家认证与咨询审核","启用","配置"]],
  "用户个人中心管理":[["用户身份统计","本科生 45%","研究生 30%","博士生 20%","查看"],["学科人数占比","工学 22%","理学 17%","医学 12%","查看"],["运行动态","新增用户 12","上传成果 8","收藏资源 23","查看"]]
};
const adminPage = () => `<section class="admin-shell"><aside class="admin-side"><a class="logo" href="index.html"><span>✦</span><b>学科智能体管理端</b></a>${adminMenus.map((x,i)=>`<button data-admin="${x}" class="${i===0?"active":""}">${x}</button>`).join("")}<a class="admin-return" href="index.html">← 返回前台</a></aside><main class="admin-main"><div id="adminPanel"></div></main></section>`;

const routes = {home:homePage,resources:resourcePage,chat:chatPage,journals:journalsPage,events:eventsPage,frontier:frontierPage,graph:graphPage,experts:expertsPage,help:helpPage,login:loginPage,register:registerPage,profile:profilePage,admin:adminPage};

function getRoute(){ return document.body.dataset.page || "home"; }
function normalizeLinks(){ document.querySelectorAll('a[href^="#/"]').forEach(a=>{const raw=a.getAttribute("href").slice(2);const parts=raw.split("?");const route=parts[0].split("/")[0]||"home";a.href=pageFile(route)+(parts[1]?`?${parts[1]}`:"");}); }
function render(){ const route=getRoute(); app.innerHTML=(routes[route]||homePage)(); document.body.dataset.route=route; nav.querySelectorAll("a").forEach(a=>a.classList.toggle("active",a.dataset.route===route)); normalizeLinks(); window.scrollTo(0,0); bindInteractions(); }

let toastTimer;
function toast(message){ const el=document.querySelector("#toast"); el.textContent=message; el.classList.add("show"); clearTimeout(toastTimer); toastTimer=setTimeout(()=>el.classList.remove("show"),2200); }
function activeText(selector){ return document.querySelector(`${selector} .active`)?.textContent.trim() || ""; }
function resourceCard(r,i){ return `<article class="resource-card"><div class="cover cover-${i%4}"><span>${r[4]}</span><i>${r[2]}</i></div><div class="resource-body"><div><span class="chip green">${r[3]}</span><span class="chip">${r[2]}</span></div><h3>${r[0]}</h3><p>${r[1]}</p><div class="card-meta"><span>2026</span><span>引用 ${126+i*9}</span><button class="collect-btn">♡ 收藏</button><button class="detail-link detail-btn" data-kind="resource" data-title="${r[0]}" data-sub="${r[1]}" data-desc="${r[2]} · ${r[3]}">详情</button></div></div></article>`; }
function bindCollectButtons(){ document.querySelectorAll(".collect-btn").forEach(b=>{if(b.dataset.bound)return;b.dataset.bound="1";b.addEventListener("click",()=>{b.textContent=b.textContent.includes("已收藏")?"♡ 收藏":"♥ 已收藏";toast(b.textContent.includes("已收藏")?"资源已加入收藏":"已取消收藏");});}); }
function bindEnrollButtons(){ document.querySelectorAll(".enroll").forEach(b=>{if(b.dataset.bound)return;b.dataset.bound="1";b.addEventListener("click",()=>openEnroll(b.dataset.title || "学术活动报名"));}); }
function applyResourceQuery(){
  const subject = new URLSearchParams(location.search).get("subject");
  if(!subject) return;
  document.querySelectorAll('[data-filter="resourceSubject"] button').forEach(b=>b.classList.toggle("active",b.textContent.trim()===subject));
}
function updateResources(){
  const type = activeText('[data-filter="resourceType"]') || "全部类型";
  const subject = activeText('[data-filter="resourceSubject"]') || "全部学科";
  const keyword = document.querySelector("#resourceSearch")?.value.trim().toLowerCase() || "";
  const list = resourceData.filter(r => (type === "全部类型" || r[2] === type) && (subject === "全部学科" || r[3] === subject) && (!keyword || r.join(" ").toLowerCase().includes(keyword)));
  document.querySelector("#resourceTitle").textContent = `${type} · ${subject}`;
  document.querySelector("#resourceCount").textContent = `共找到 ${list.length} 条`;
  document.querySelector("#resourceList").innerHTML = list.length ? list.map(resourceCard).join("") : `<div class="empty-state">暂无匹配资源，可以换一个资源类型、学科或关键词。</div>`;
  bindCollectButtons();
  bindDetailButtons();
}
function updateJournals(){
  const subject = document.querySelector("#journalSubjectTabs .active")?.dataset.subject || subjects[0];
  const list = journalData[subject] || [];
  document.querySelector("#journalTitle").textContent = `${subject} · 顶级/代表性期刊`;
  document.querySelector("#journalCount").textContent = `共收录 ${list.length} 种`;
  document.querySelector("#journalList").innerHTML = list.length ? list.map(journalCard).join("") : `<div class="empty-state">暂无匹配期刊</div>`;
  bindDetailButtons();
}
function updateEvents(){
  const type = activeText('[data-filter="eventType"]') || "全部活动";
  const subject = activeText('[data-filter="eventSubject"]') || "全部学科";
  const list = eventData.filter(e => (type === "全部活动" || e[1] === type) && (subject === "全部学科" || e[2] === subject));
  document.querySelector("#eventTitle").textContent = `${type} · ${subject}`;
  document.querySelector("#eventCount").textContent = `共 ${list.length} 场`;
  document.querySelector("#eventList").innerHTML = list.length ? list.map(eventCard).join("") : `<div class="empty-state">暂无匹配活动，后续可接入真实会议信息源。</div>`;
  bindEnrollButtons();
  bindDetailButtons();
}
function updateFrontier(){
  const type = activeText('[data-filter="frontierType"]') || "全部";
  const subject = activeText('[data-filter="frontierSubject"]') || "全部学科";
  const list = frontierData.filter(n => (type === "全部" || n[1] === type) && (subject === "全部学科" || n[2] === subject));
  document.querySelector("#frontierTitle").textContent = `${type === "全部" ? "全部动态" : type} · ${subject}`;
  document.querySelector("#frontierCount").textContent = `共 ${list.length} 条`;
  document.querySelector("#frontierList").innerHTML = list.length ? list.map(frontierCard).join("") : `<div class="empty-state">暂无匹配动态，后续可接入新闻、会议与报告数据源。</div>`;
  bindDetailButtons();
}
function updateHelp(){
  const key = document.querySelector("#helpTabs .active")?.dataset.help || "使用指南";
  const item = helpData[key];
  document.querySelector("#helpPanel").innerHTML = `<h2>${key}</h2><div class="guide-card"><i>${item.icon}</i><div><b>${key}</b><p>${item.intro}</p></div></div>${item.questions.map((q,i)=>`<details ${i===0?"open":""}><summary>${q[0]}<span>＋</span></summary><p>${q[1]}</p></details>`).join("")}<div class="feedback-box"><div><b>没有找到答案？</b><p>提交问题或建议，学科服务团队将及时回复。</p></div><button class="btn primary" id="feedbackBtn">在线反馈</button></div>`;
  document.querySelector("#feedbackBtn")?.addEventListener("click",()=>toast("反馈入口将在后端阶段接入"));
}
function updateProfile(){
  const key = document.querySelector("#profileTabs .active")?.dataset.profile || "个人信息";
  const rows = profileData[key] || [];
  document.querySelector("#profileContent").innerHTML = `<h3>${key}</h3><div class="profile-fields">${rows.map(x=>`<label>${x[0]}<span>${x[1]}</span></label>`).join("")}</div>`;
}
function adminOverview(){
  return `<div class="admin-top"><div><span>ADMIN CONSOLE</span><h1>数据概览</h1><p>对应 PDF 13：统计卡、访问趋势、学科资源分布、最新待办。</p></div><a class="outline-btn" href="index.html">返回前台</a></div><div class="admin-kpis">${[["用户总数","1,286","+5.2%"],["今日问答","67","+12.3%"],["待审资源","8","需处理"],["系统状态","运行中","正常"]].map(x=>`<article><span>${x[0]}</span><b>${x[1]}</b><em>${x[2]}</em></article>`).join("")}</div><div class="admin-dashboard"><section class="admin-chart"><h3>近7天访问趋势</h3><div class="line-chart"><i style="height:45%"></i><i style="height:38%"></i><i style="height:62%"></i><i style="height:55%"></i><i style="height:76%"></i><i style="height:42%"></i><i style="height:36%"></i></div></section><section class="admin-chart"><h3>学科资源分布</h3><div class="donut"></div><p>工学 22% · 医学 18% · 理学 16% · 交叉学科 12%</p></section></div><section class="admin-table"><div class="panel-head"><h3>最新快捷事项</h3><button class="outline-btn admin-action">查看全部</button></div><table><tbody>${[["新注册用户审核","用户管理","今日"],["学术成果待审核","资源管理","30分钟前"],["期刊评价待审核","期刊评价管理","1小时前"],["专家认证材料待审核","专家管理","昨日"]].map(r=>`<tr>${r.map(c=>`<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></section>`;
}
function adminTablePage(key){
  const rows = adminRows[key] || [];
  const filterLine = key==="资源管理" ? ["全部","学术成果","教材资源","网课视频","前沿动态","学术著作"] : key==="期刊评价管理" ? ["全部","待审核","已通过","已拒绝"] : key==="专家咨询管理" ? ["全部","待回复","已回复","超时"] : ["全部","待审核","已发布","已认证","已结束"];
  return `<div class="admin-top"><div><span>ADMIN MODULE</span><h1>${key}</h1><p>对应 PDF 的 ${key} 页面：筛选、搜索、列表、新增/审核/编辑操作。</p></div><button class="btn primary admin-action">+ ${key.includes("评价")||key.includes("咨询")?"批量处理":"添加"}</button></div><div class="admin-filter"><div>${filterLine.map((x,i)=>`<button class="${i===0?"active":""}">${x}</button>`).join("")}</div><input placeholder="搜索${key.replace("管理","")}名称或关键词"></div><section class="admin-table"><table><thead><tr>${["名称/事项","类型/学科","状态/机构","指标/人数","操作"].map(h=>`<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map(r=>`<tr>${r.map((c,i)=>`<td ${i===4?'class="admin-ops"':''}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></section><div class="admin-form-preview"><h3>${key}表单字段预览</h3><div class="form-grid">${["标题/名称","学科分类","类型/状态","封面图片","来源链接","负责人","发布时间","审核备注"].map(x=>`<label>${x}<input placeholder="${x}"></label>`).join("")}</div><button class="btn primary admin-action">保存草稿</button></div>`;
}
function updateAdmin(){
  const key = document.querySelector(".admin-side button.active")?.dataset.admin || "数据概览";
  document.querySelector("#adminPanel").innerHTML = key==="数据概览" ? adminOverview() : adminTablePage(key);
  bindDetailButtons();
}
function bindDetailButtons(){
  document.querySelectorAll(".detail-btn").forEach(b=>{if(b.dataset.bound)return;b.dataset.bound="1";b.addEventListener("click",()=>openDetail(b.dataset.kind||"resource", b.dataset.title||"详情", b.dataset.sub||"平台数据", b.dataset.desc||"展示基础信息、业务信息和数据溯源。"));});
  document.querySelectorAll(".expert-detail").forEach(b=>{if(b.dataset.bound)return;b.dataset.bound="1";b.addEventListener("click",()=>openAchievements(b.dataset.expert||"专家"));});
  document.querySelectorAll(".event-detail").forEach(b=>{if(b.dataset.bound)return;b.dataset.bound="1";b.addEventListener("click",()=>openEventDetail(b.dataset));});
  document.querySelectorAll(".admin-action").forEach(b=>{if(b.dataset.bound)return;b.dataset.bound="1";b.addEventListener("click",()=>openAdminForm(document.querySelector(".admin-side button.active")?.dataset.admin || "管理端"));});
}
function bindFilterButtons(){ document.querySelectorAll(".filter-line,.subject-tabs,.mode-tabs,.role-tabs,.help-layout aside,.admin-side,.profile-tabs").forEach(group=>group.addEventListener("click",e=>{if(e.target.tagName!=="BUTTON")return;group.querySelectorAll("button").forEach(x=>x.classList.remove("active"));e.target.classList.add("active");if(group.dataset.filter==="resourceType"||group.dataset.filter==="resourceSubject")updateResources();if(group.id==="journalSubjectTabs")updateJournals();if(group.dataset.filter==="eventType"||group.dataset.filter==="eventSubject")updateEvents();if(group.dataset.filter==="frontierType"||group.dataset.filter==="frontierSubject")updateFrontier();if(group.id==="helpTabs")updateHelp();if(group.classList.contains("admin-side"))updateAdmin();if(group.id==="profileTabs")updateProfile();})); }
function bindInteractions(){
  bindFilterButtons();
  if(document.querySelector("#resourceList")){ applyResourceQuery(); updateResources(); }
  if(document.querySelector("#journalList")) updateJournals();
  if(document.querySelector("#eventList")) updateEvents();
  if(document.querySelector("#frontierList")) updateFrontier();
  if(document.querySelector("#helpPanel")) updateHelp();
  if(document.querySelector("#adminPanel")) updateAdmin();
  if(document.querySelector("#profileContent")) updateProfile();
  bindCollectButtons();
  bindEnrollButtons();
  bindDetailButtons();
  document.querySelectorAll(".consult").forEach(b=>b.addEventListener("click",()=>openConsult(b.dataset.expert)));
  document.querySelectorAll(".tool-card").forEach(b=>b.addEventListener("click",()=>{document.querySelectorAll(".tool-card").forEach(x=>x.classList.remove("selected"));b.classList.add("selected");document.querySelector("#chatInput")&&(document.querySelector("#chatInput").placeholder=`请输入与「${b.textContent.trim()}」相关的学术问题…`);}));
  document.querySelectorAll(".question-item").forEach(b=>b.addEventListener("click",()=>{const text=b.textContent.replace(/[＋›]/g,"").replace(/^[0-9]+/,"").trim();const input=document.querySelector("#chatInput");if(input){input.value=text;input.focus();}}));
  document.querySelectorAll(".admin-filter button").forEach(b=>b.addEventListener("click",()=>{b.parentElement.querySelectorAll("button").forEach(x=>x.classList.remove("active"));b.classList.add("active");toast(`已筛选：${b.textContent.trim()}`);}));
  document.querySelectorAll(".admin-ops").forEach(td=>td.addEventListener("click",()=>openAdminForm(document.querySelector(".admin-side button.active")?.dataset.admin || "管理端")));
  document.querySelector("#sendQuestion")?.addEventListener("click",()=>{const q=document.querySelector("#chatInput").value.trim();toast(q?"问题已提交（静态演示）":"请先输入问题");});
  document.querySelector("#resourceSearchBtn")?.addEventListener("click",()=>{updateResources();toast("已按关键词筛选演示资源");});
  document.querySelector("#resourceSearch")?.addEventListener("keydown",e=>{if(e.key==="Enter")updateResources();});
  document.querySelector("#helpSearchBtn")?.addEventListener("click",()=>toast("帮助搜索将在后端阶段接入全文索引"));
  document.querySelector("#refreshGraph")?.addEventListener("click",()=>toast("知识图谱已重新布局"));
  document.querySelector("#feedbackBtn")?.addEventListener("click",()=>toast("反馈入口将在后端阶段接入"));
  document.querySelector("#loginSubmit")?.addEventListener("click",()=>{localStorage.setItem("subjectAgentDemoAuth","1");const role=document.querySelector(".role-tabs .active")?.textContent.trim()||"用户登录";localStorage.setItem("subjectAgentRole",role);location.href=role.includes("智能")||role.includes("管理")?"admin.html":"profile.html";});
  document.querySelector("#registerSubmit")?.addEventListener("click",()=>{localStorage.setItem("subjectAgentDemoAuth","1");location.href="profile.html";});
}
function openConsult(name){ const modal=document.querySelector("#modalBackdrop"); modal.hidden=false; modal.innerHTML=`<div class="consult-modal"><button class="modal-close" aria-label="关闭">×</button><div class="modal-expert"><span>${name.slice(-1)}</span><div><b>${name}</b><small>在线 · 通常在1小时内回复</small></div></div><h3>选择咨询主题</h3><div class="topic-grid">${["研究方向指导","论文写作建议","课题申报咨询","实验设计讨论","学术合作洽谈"].map(x=>`<button>${x}</button>`).join("")}</div><textarea placeholder="请简要描述你的问题…"></textarea><button class="btn primary full" id="startConsult">发起咨询</button></div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); modal.querySelector("#startConsult").addEventListener("click",()=>{modal.hidden=true;toast("咨询请求已创建（静态演示）");}); }
function openDetail(kind,title,sub,desc){ const modal=document.querySelector("#modalBackdrop"); const labels={resource:"资源详情",journal:"期刊详情",expert:"专家详情",frontier:"前沿动态详情"}; const journalBlock=kind==="journal"?`<div class="detail-section"><b>期刊字段</b><ul><li>ISSN：1000-0000　CN：11-0000/C　语种：中文/英文</li><li>主管单位：高校/学会/出版社　主办单位：学术机构</li><li>投稿邮箱：submit@example.org　联系电话：010-12345678</li><li>学子评价：审稿周期、录用经验、投稿避坑、真实反馈</li></ul></div><button class="outline-btn full journal-review-btn">分享投稿评价</button>`:""; const frontierBlock=kind==="frontier"?`<div class="detail-section"><b>动态来源与后续动作</b><ul><li>来源类型：会议公告 / 研究报告 / 行业新闻 / 标准动态</li><li>关联学科：可进入知识图谱查看主题关联</li><li>后续管理：进入管理端「资源管理/数据源管理」维护来源与更新时间</li></ul></div>`:""; modal.hidden=false; modal.innerHTML=`<div class="consult-modal detail-modal"><button class="modal-close" aria-label="关闭">×</button><span class="chip blue">${labels[kind]||"详情"}</span><h2>${title}</h2><p class="detail-sub">${sub}</p><div class="detail-section"><b>核心信息</b><p>${desc}</p></div>${journalBlock}${frontierBlock}<div class="detail-section"><b>原型颗粒度字段</b><ul><li>基础信息：标题、学科、类型、来源、更新时间</li><li>业务信息：审核状态、收藏量、引用量、推荐权重</li><li>溯源信息：数据库来源、DOI/ISBN、采集批次、负责人</li></ul></div><button class="btn primary full">加入后续开发清单</button></div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); modal.querySelector(".btn").addEventListener("click",()=>{modal.hidden=true;toast("已标记为需要后端接口支持的详情字段");}); modal.querySelector(".journal-review-btn")?.addEventListener("click",()=>openJournalReview(title)); }
function openAchievements(name){ const modal=document.querySelector("#modalBackdrop"); modal.hidden=false; modal.innerHTML=`<div class="consult-modal detail-modal"><button class="modal-close">×</button><span class="chip blue">学术成果</span><h2>${name}</h2>${["基于深度学习的图书馆语义检索方法研究","多模态大模型在科研支持中的应用","知识图谱增强型学科服务平台建设"].map((x,i)=>`<div class="detail-section"><b>${x}</b><p>期刊：${["计算机学报","Science Advances","中国图书馆学报"][i]} · 年份：202${4+i} · 引用 ${45+i*37} 次</p></div>`).join("")}</div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); }
function openEventDetail(d){ const modal=document.querySelector("#modalBackdrop"); modal.hidden=false; modal.innerHTML=`<div class="consult-modal detail-modal"><button class="modal-close">×</button><span class="chip blue">${d.type}</span><h2>${d.title}</h2><p class="detail-sub">${d.date} · ${d.place} · 已报名 ${d.count} 人</p><div class="detail-section"><b>活动介绍</b><p>围绕${d.subject}前沿议题展开主题报告、圆桌讨论、案例分享和实践交流。</p></div><div class="detail-section"><b>报名要求</b><ul><li>高校师生或相关研究人员</li><li>提交姓名、单位、联系方式</li><li>部分活动需上传研究方向或作品摘要</li></ul></div><button class="btn primary full enroll" data-title="${d.title}">立即报名</button></div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); modal.querySelector(".enroll").addEventListener("click",()=>openEnroll(d.title)); }
function openEnroll(title){ const modal=document.querySelector("#modalBackdrop"); modal.hidden=false; modal.innerHTML=`<div class="consult-modal detail-modal"><button class="modal-close">×</button><span class="chip blue">活动报名</span><h2>${title}</h2><label>姓名<input placeholder="请输入姓名"></label><label>单位/学院<input placeholder="请输入单位或学院"></label><label>联系方式<input placeholder="手机号或邮箱"></label><label>报名说明<textarea placeholder="可填写研究方向、参会目的或作品说明"></textarea></label><button class="btn primary full">提交报名</button></div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); modal.querySelector(".btn").addEventListener("click",()=>{modal.hidden=true;toast("报名已提交，进入管理端「学术活动管理」审核队列");}); }
function openAdminForm(moduleName){ const modal=document.querySelector("#modalBackdrop"); modal.hidden=false; modal.innerHTML=`<div class="consult-modal detail-modal"><button class="modal-close">×</button><span class="chip blue">管理端操作</span><h2>${moduleName}</h2><p class="detail-sub">对应后台新增、编辑、审核、角色配置或日志操作</p>${["名称/标题","学科/类型","状态/权限","负责人","审核备注"].map(x=>`<label>${x}<input placeholder="${x}"></label>`).join("")}<label>详细说明<textarea placeholder="填写内容说明、审核意见或配置描述"></textarea></label><button class="btn primary full">保存并进入审核流</button></div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); modal.querySelector(".btn").addEventListener("click",()=>{modal.hidden=true;toast(`${moduleName} 操作已保存（静态演示）`);}); }
function openJournalReview(title){ const modal=document.querySelector("#modalBackdrop"); modal.hidden=false; modal.innerHTML=`<div class="consult-modal detail-modal"><button class="modal-close">×</button><span class="chip blue">投稿评价</span><h2>${title}</h2><label>审稿周期<input placeholder="如：3个月"></label><label>录用结果<input placeholder="录用 / 退修 / 拒稿"></label><label>评价内容<textarea placeholder="分享投稿经验、审稿意见、避坑建议"></textarea></label><button class="btn primary full">提交评价</button></div>`; modal.querySelector(".modal-close").addEventListener("click",()=>modal.hidden=true); modal.querySelector(".btn").addEventListener("click",()=>{modal.hidden=true;toast("投稿评价已提交，进入管理端「期刊评价管理」审核");}); }

document.querySelector("#globalSearch").addEventListener("click",()=>toast("全站搜索将在功能开发阶段接入"));
syncAuthHeader();
render();
