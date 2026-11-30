import { promisify } from "node:util";
import { randomBytes, scrypt } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { db, pool } from "./client.js";
import {
  browseRecords,
  chatMessages,
  events,
  experts,
  faqs,
  friendLinks,
  frontierNews,
  journalReviews,
  localUsers,
  partners,
  resourceFavorites,
  resources,
  siteSettings,
  subjectDatabases,
  userPublications,
  userReviews,
  users
} from "./schema.js";

const scryptAsync = promisify(scrypt);
const subjects = ["哲学", "经济学", "法学", "教育学", "文学", "历史学", "理学", "工学", "农学", "医学", "管理学", "艺术学", "交叉学科"] as const;

const topics: Record<(typeof subjects)[number], string> = {
  哲学: "技术哲学与人工智能伦理",
  经济学: "数字经济与平台治理",
  法学: "数据权利与算法规制",
  教育学: "智能教育与学习分析",
  文学: "数字人文与文本计算",
  历史学: "数字史学与档案知识组织",
  理学: "量子信息与复杂系统",
  工学: "智能制造与可信人工智能",
  农学: "智慧农业与种质资源",
  医学: "循证医学与医学信息学",
  管理学: "知识管理与组织创新",
  艺术学: "计算艺术与数字遗产",
  交叉学科: "生成式人工智能与知识图谱"
};

const resourceMeta = [
  { resourceType: "paper", label: "学术成果", suffix: "研究进展与方法评述" },
  { resourceType: "textbook", label: "教材教参", suffix: "课程教学与学习指南" },
  { resourceType: "reference", label: "学术著作", suffix: "理论基础与实践体系" },
  { resourceType: "video", label: "网课视频", suffix: "公开课与案例讲解" },
  { resourceType: "frontier", label: "前沿动态", suffix: "年度趋势与关键问题" }
] as const;

const journalCatalog: Record<(typeof subjects)[number], { name: string; publisher: string }> = {
  哲学: { name: "Mind", publisher: "Oxford University Press" },
  经济学: { name: "American Economic Review", publisher: "American Economic Association" },
  法学: { name: "Harvard Law Review", publisher: "Harvard Law Review Association" },
  教育学: { name: "Review of Educational Research", publisher: "AERA / SAGE" },
  文学: { name: "PMLA", publisher: "Modern Language Association" },
  历史学: { name: "American Historical Review", publisher: "Oxford University Press" },
  理学: { name: "Nature", publisher: "Springer Nature" },
  工学: { name: "IEEE TPAMI", publisher: "IEEE" },
  农学: { name: "Field Crops Research", publisher: "Elsevier" },
  医学: { name: "New England Journal of Medicine", publisher: "Massachusetts Medical Society" },
  管理学: { name: "Academy of Management Journal", publisher: "Academy of Management" },
  艺术学: { name: "The Art Bulletin", publisher: "College Art Association" },
  交叉学科: { name: "Nature Human Behaviour", publisher: "Springer Nature" }
};

const journalIssn: Record<(typeof subjects)[number], string> = {
  哲学: "0026-4423",
  经济学: "0002-8282",
  法学: "0017-811X",
  教育学: "0034-6543",
  文学: "0030-8129",
  历史学: "0002-8762",
  理学: "0028-0836",
  工学: "0162-8828",
  农学: "0378-4290",
  医学: "0028-4793",
  管理学: "0001-4273",
  艺术学: "0004-3079",
  交叉学科: "2397-3374"
};

const expertCatalog: Record<(typeof subjects)[number], { name: string; institution: string }> = {
  哲学: { name: "周明远", institution: "北京大学" },
  经济学: { name: "李文博", institution: "复旦大学" },
  法学: { name: "陈思衡", institution: "中国政法大学" },
  教育学: { name: "赵清华", institution: "北京师范大学" },
  文学: { name: "孙若溪", institution: "南京大学" },
  历史学: { name: "吴承志", institution: "武汉大学" },
  理学: { name: "何静川", institution: "中国科学技术大学" },
  工学: { name: "郑一帆", institution: "清华大学" },
  农学: { name: "林禾", institution: "中国农业大学" },
  医学: { name: "郭晓云", institution: "北京协和医学院" },
  管理学: { name: "罗知行", institution: "浙江大学" },
  艺术学: { name: "唐可心", institution: "中央美术学院" },
  交叉学科: { name: "张立群", institution: "北京大学" }
};

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

async function tableIsEmpty(table: any) {
  const [row] = await db.select({ value: count() }).from(table);
  return (row?.value ?? 0) === 0;
}

async function seedUsers() {
  const seedUsers = [
    { name: "管理员", email: "admin@university.edu.cn", role: "admin" as const },
    { name: "专家用户", email: "expert@university.edu.cn", role: "expert" as const },
    { name: "普通用户", email: "user@university.edu.cn", role: "user" as const }
  ];
  for (const item of seedUsers) {
    await db.insert(users).values(item).onDuplicateKeyUpdate({ set: { name: item.name, role: item.role } });
  }

  const demoAccounts = [
    { email: "admin@university.edu.cn", username: "admin", displayName: "管理员", password: "Admin123!", role: "admin" as const },
    { email: "expert@university.edu.cn", username: "expert", displayName: "专家用户", password: "Expert123!", role: "expert" as const },
    { email: "user@university.edu.cn", username: "user", displayName: "普通用户", password: "User12345!", role: "user" as const }
  ];
  for (const account of demoAccounts) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, account.email)).limit(1);
    if (!user) continue;
    const [existing] = await db.select({ id: localUsers.id }).from(localUsers).where(eq(localUsers.username, account.username)).limit(1);
    if (!existing) {
      await db.insert(localUsers).values({
        userId: user.id,
        username: account.username,
        displayName: account.displayName,
        email: account.email,
        role: account.role,
        passwordHash: await hashPassword(account.password)
      });
    }
  }
}

async function seedContent() {
  if (await tableIsEmpty(resources)) {
    await db.insert(resources).values(subjects.flatMap((subject, subjectIndex) =>
      resourceMeta.map((meta, typeIndex) => ({
        title: `${topics[subject]}：${meta.suffix}`,
        resourceType: meta.resourceType,
        subject,
        author: `${subject}学科服务团队`,
        description: `围绕${topics[subject]}汇集${meta.label}，提供摘要、主题词、来源信息和相关资源推荐。`,
        tags: [subject, meta.label, topics[subject].split("与")[0]],
        sourceName: "高校图书馆学科资源库",
        publicationYear: typeIndex < 2 ? 2026 : 2025,
        citations: 32 + subjectIndex * 11 + typeIndex * 7,
        isFeatured: subjectIndex < 4 && typeIndex === 0,
        status: "published" as const
      }))
    ));
  }

  if (await tableIsEmpty(subjectDatabases)) {
    await db.insert(subjectDatabases).values(subjects.map((subject, index) => ({
      name: journalCatalog[subject].name,
      englishName: journalCatalog[subject].name,
      subject,
      issn: journalIssn[subject],
      publisher: journalCatalog[subject].publisher,
      publicationPeriod: ["周刊", "月刊", "双月刊", "季刊"][index % 4],
      language: "英文",
      databaseType: "journal" as const,
      description: `${subject}领域具有国际影响力的顶级或代表性期刊，适合用于选刊与研究前沿跟踪。`,
      accessType: "subscription" as const,
      isCore: true,
      sortOrder: index + 1,
      status: "published" as const
    })));
  }

  if (await tableIsEmpty(events)) {
    await db.insert(events).values(subjects.map((subject, index) => ({
      title: `2026 ${topics[subject]}学术论坛`,
      eventType: (["conference", "competition", "salon", "forum", "seminar", "workshop"] as const)[index % 6],
      subject,
      location: index % 3 === 0 ? "线上会议" : `${["北京", "上海", "南京", "武汉", "杭州"][index % 5]} · 高校报告厅`,
      startsAt: new Date(2026, 7 + (index % 3), 5 + index, 9, 0, 0),
      endsAt: new Date(2026, 7 + (index % 3), 5 + index, 17, 0, 0),
      organizer: `${subject}学科服务联盟`,
      capacity: 120 + index * 20,
      status: "published" as const,
      description: `围绕${topics[subject]}设置主题报告、圆桌交流和研究方法分享。`
    })));
  }

  if (await tableIsEmpty(frontierNews)) {
    await db.insert(frontierNews).values(subjects.map((subject, index) => ({
      title: `${subject}前沿趋势：2026 年度值得关注的研究方向`,
      newsType: (["conference", "report", "news", "standard", "trend"] as const)[index % 5],
      subject,
      sourceName: "学科前沿编辑部",
      summary: `围绕${topics[subject]}梳理代表性成果、关键议题和可能影响。`,
      hot: index < 6,
      publishedAt: new Date(2026, 6, 10 + index, 10, 0, 0)
    })));
  }

  if (await tableIsEmpty(experts)) {
    await db.insert(experts).values(subjects.map((subject, index) => ({
      name: expertCatalog[subject].name,
      title: "教授 · 博士生导师",
      institution: expertCatalog[subject].institution,
      subject,
      bio: `长期从事${topics[subject]}研究与人才培养。`,
      researchAreas: topics[subject].split("与"),
      publications: [
        { title: `${topics[subject].split("与")[0]}研究综述`, year: 2024, venue: `${subject}学报` },
        { title: `${topics[subject]}的方法与实践`, year: 2025, venue: "学科服务研究" },
        { title: `${subject}领域${topics[subject].split("与")[1] ?? "前沿"}进展报告`, year: 2026, venue: "高校学术文库" }
      ],
      projects: [
        { title: `${topics[subject].split("与")[0]}专项研究课题`, status: "在研" },
        { title: `${subject}学科知识服务建设项目`, status: "结项" }
      ],
      influenceScore: 72 + (index * 5) % 25,
      verified: true,
      isActive: true
    })));
  }

  if (await tableIsEmpty(faqs)) {
    await db.insert(faqs).values([
      {
        category: "使用指南", question: "如何开始使用学科智能体？", summary: "从公开浏览开始，登录后再使用需要保存个人记录的服务。",
        answer: "首页和七个前台模块的公开内容可直接浏览。收藏资源、报名活动、投稿评价、专家咨询和科研工作区会产生个人记录，因此需要使用对应角色账号登录。",
        steps: ["从首页选择学科资源、期刊导航等公开模块", "需要保存记录时选择正确角色登录", "在个人中心查看收藏、报名、咨询与反馈进度"],
        sourceName: "高校图书馆学科智能体平台使用说明",
        relatedQuestions: ["为什么部分功能需要登录？"], rightsNote: "平台自制使用说明，以当前上线版本为准。", reviewedAt: new Date(), sortOrder: 1
      },
      {
        category: "功能介绍", question: "平台包含哪些核心模块？", summary: "平台提供七个前台学术服务模块，各模块保持独立的信息架构与服务边界。",
        answer: "前台包括学科资源、智能问答、期刊导航、学术活动、前沿动态、知识图谱和专家学者。学术活动承载可报名事件，前沿动态承载新闻、报告与标准材料，二者不会因名称相近而混用。",
        steps: ["在顶部导航选择目标模块", "使用模块自己的学科、类型或关键词筛选", "进入详情核对来源、更新时间和可用服务"],
        sourceName: "高校图书馆学科智能体平台功能说明",
        relatedQuestions: ["如何开始使用学科智能体？"], rightsNote: "平台自制功能说明，不承诺尚未上线的服务。", reviewedAt: new Date(), sortOrder: 2
      },
      {
        category: "数据溯源", question: "资源数据来自哪里？", summary: "每条公开内容应展示来源、官方入口、权利状态与最后复核时间。",
        answer: "平台数据来自高校馆藏、权威机构官网、开放学术数据库、合作数据源及管理员审核内容。详情页保留 DOI、ISBN、ISSN、标准号或官方链接等可核验标识；来源失效、撤稿或权利变化后应及时撤回并修订。",
        steps: ["在详情页查看来源与最后复核时间", "通过官方入口核对原始记录", "发现失效、撤稿或字段错误时提交在线反馈"],
        sourceName: "高校图书馆学科智能体平台数据治理说明",
        relatedQuestions: ["平台包含哪些核心模块？"], rightsNote: "平台仅展示自制说明和获准元数据，第三方内容权利归原权利人。", reviewedAt: new Date(), sortOrder: 3
      },
      {
        category: "账户问题", question: "为什么部分功能需要登录？", summary: "登录用于保护个人收藏、报名、咨询、投稿与研究工作区数据。",
        answer: "普通用户、专家和管理员使用各自入口登录。专家注册需要补充职称、机构、学科与研究方向并等待管理员审核；管理员账号不开放自助注册。角色发生变更后，账号只能从变更后的角色入口登录。",
        steps: ["在登录页选择与当前账号一致的角色", "勾选用户安全隐私协议后登录", "账号角色或状态异常时通过在线反馈联系管理员"],
        sourceName: "高校图书馆学科智能体平台账户说明",
        relatedQuestions: ["如何开始使用学科智能体？"], rightsNote: "平台自制账户说明，安全策略以当前系统规则为准。", reviewedAt: new Date(), sortOrder: 4
      }
    ]);
  }

  if (await tableIsEmpty(partners)) {
    await db.insert(partners).values([
      { name: "北京大学", partnerType: "高校", logoUrl: "/partners/pku.svg", websiteUrl: "https://www.pku.edu.cn", sortOrder: 1 },
      { name: "清华大学", partnerType: "高校", logoUrl: "/partners/tsinghua.svg", websiteUrl: "https://www.tsinghua.edu.cn", sortOrder: 2 },
      { name: "国家图书馆", partnerType: "图书馆", logoUrl: "/partners/nlc.svg", websiteUrl: "https://www.nlc.cn", sortOrder: 3 },
      { name: "复旦大学", partnerType: "高校", logoUrl: "/partners/fudan.svg", websiteUrl: "https://www.fudan.edu.cn", sortOrder: 4 },
      { name: "浙江大学", partnerType: "高校", logoUrl: "/partners/zju.png", websiteUrl: "https://www.zju.edu.cn", sortOrder: 5 },
      { name: "CALIS", partnerType: "共建平台", logoUrl: "/partners/calis.jpg", websiteUrl: "https://www.calis.edu.cn", sortOrder: 6 }
    ]);
  }

  if (await tableIsEmpty(friendLinks)) {
    await db.insert(friendLinks).values([
      { name: "中国高等教育文献保障系统", url: "https://www.calis.edu.cn", description: "高校图书馆资源共享与服务协作平台", sortOrder: 1 },
      { name: "国家哲学社会科学文献中心", url: "https://www.ncpssd.cn", description: "哲学社会科学公益学术信息平台", sortOrder: 2 }
    ]);
  }

  if (await tableIsEmpty(userReviews)) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "user@university.edu.cn")).limit(1);
    if (user) {
      await db.insert(userReviews).values({
        userId: user.id,
        userName: "林同学",
        rating: 5,
        content: "知识资源检索和智能问答结合得很好，帮助我快速梳理了研究方向。",
        likes: 36,
        isFeatured: true,
        status: "published"
      });
    }
  }

  // 自备测试米：演示用户的收藏与浏览记录，保证每张表都有可验证数据
  if (await tableIsEmpty(resourceFavorites)) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "user@university.edu.cn")).limit(1);
    const demoResources = await db.select({ id: resources.id }).from(resources).limit(2);
    if (user && demoResources.length) {
      await db.insert(resourceFavorites).values(demoResources.map((resource) => ({ userId: user.id, resourceId: resource.id })));
    }
  }
  if (await tableIsEmpty(browseRecords)) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "user@university.edu.cn")).limit(1);
    const demoResources = await db.select({ id: resources.id, title: resources.title, subject: resources.subject }).from(resources).limit(2);
    if (user && demoResources.length) {
      await db.insert(browseRecords).values(demoResources.map((resource) => ({
        userId: user.id,
        module: "学科资源",
        itemId: `db-resource-${resource.id}`,
        title: resource.title,
        subject: resource.subject
      })));
    }
  }

  if (await tableIsEmpty(userPublications)) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "user@university.edu.cn")).limit(1);
    if (user) {
      await db.insert(userPublications).values([
        {
          userId: user.id,
          title: "图书馆知识服务模型研究",
          publicationType: "论文",
          authors: "林同学",
          journal: "大学图书馆学报",
          publicationYear: 2026,
          description: "面向高校学科服务的智能知识组织与问答研究。",
          status: "pending"
        },
        {
          userId: user.id,
          title: "学术资源知识图谱平台",
          publicationType: "项目",
          authors: "林同学",
          publicationYear: 2025,
          description: "跨学科学术资源关联与可视化探索平台。",
          status: "approved"
        }
      ]);
    }
  }

  if (await tableIsEmpty(journalReviews)) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "user@university.edu.cn")).limit(1);
    const [journal] = await db.select({ id: subjectDatabases.id, name: subjectDatabases.name }).from(subjectDatabases).limit(1);
    if (user && journal) {
      await db.insert(journalReviews).values({
        databaseId: journal.id,
        journalName: journal.name,
        userId: user.id,
        userName: "林同学",
        reviewCycle: "约 3 个月",
        acceptanceExperience: "审稿意见专业，修改后录用。",
        pitfalls: "投稿前需仔细核对格式与数据可用性声明。",
        rating: 5,
        status: "pending"
      });
    }
  }

  if (await tableIsEmpty(chatMessages)) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "user@university.edu.cn")).limit(1);
    const [expert] = await db.select({ id: experts.id }).from(experts).limit(1);
    if (user && expert) {
      await db.insert(chatMessages).values({
        userId: user.id,
        sessionId: `expert-${expert.id}-user-${user.id}`,
        role: "user",
        content: "请问这个研究方向适合采用哪些核心研究方法？",
        citations: [{ expertId: expert.id }]
      });
    }
  }

  if (await tableIsEmpty(siteSettings)) {
    await db.insert(siteSettings).values([
      { settingKey: "site_name", settingValue: "高校图书馆学科智能体平台", description: "站点名称" },
      { settingKey: "subjects", settingValue: subjects, description: "十三大学科分类" },
      {
        settingKey: "llm.config",
        settingValue: {
          provider: "OpenAI 兼容接口",
          modelName: "academic-assistant",
          endpoint: "",
          recallLimit: 8,
          citationStrategy: "required",
          safetyEnabled: true,
          temperature: 0.3,
          maxTokens: 4096
        },
        description: "学科智能体模型服务、知识库检索、引用与安全策略"
      }
    ]);
  }
}

async function main() {
  await seedUsers();
  await seedContent();
  console.log("数据库初始化完成：账号、十三大学科资源、期刊、活动、前沿、专家及基础配置已写入。");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
