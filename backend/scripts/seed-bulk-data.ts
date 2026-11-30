import { sql } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { env } from "../src/env.js";
import { events, experts, frontierNews, resources } from "../src/db/schema.js";

// 大规模测试数据生成（学术活动 / 前沿动态 / 专家学者 / 学科资源）。
// 说明：这些是**自备的测试米**，用于在甲方正式数据到位前验证系统在真实体量下的表现。
// 生成原则：字段完整、语义合理、组合多样、无重复标题；机构与人名为虚构，不冒用真实个人身份。
// 期刊数据不在此列——期刊为真实采集（见 fetch-journals.ts），绝不编造。

const SUBJECTS = ["哲学", "经济学", "法学", "教育学", "文学", "历史学", "理学", "工学", "农学", "医学", "管理学", "艺术学", "交叉学科"] as const;
type Subject = (typeof SUBJECTS)[number];

// ============ 各学科的真实感语料：研究方向、方法、术语 ============
const SUBJECT_TOPICS: Record<Subject, string[]> = {
  哲学: ["技术伦理与人工智能治理", "现象学与身体经验", "分析哲学中的意义理论", "先秦儒家政治哲学", "科学哲学与实在论争论", "德国古典哲学的自由概念", "环境伦理与代际正义", "心灵哲学与意识难题"],
  经济学: ["数字经济与平台治理", "共同富裕与收入分配", "碳交易市场机制设计", "县域经济高质量发展", "金融风险传染与宏观审慎", "人口老龄化与劳动供给", "产业链韧性与供应链安全", "消费复苏的微观基础"],
  法学: ["数据权利与算法规制", "个人信息保护的合规路径", "刑事诉讼中的证据规则", "民法典合同编适用问题", "涉外法治与国际商事仲裁", "环境公益诉讼实践", "知识产权惩罚性赔偿", "行政处罚裁量基准"],
  教育学: ["智能教育与学习分析", "拔尖创新人才培养", "教育评价改革与破五唯", "职业教育产教融合", "乡村教师队伍建设", "学生心理健康支持体系", "课程思政的实施路径", "高等教育国际化"],
  文学: ["数字人文与文本挖掘", "中国现当代小说叙事", "比较文学与世界文学", "网络文学的生产机制", "古典诗词的接受史", "翻译文学与文化传播", "生态批评与自然书写", "文学地理学方法"],
  历史学: ["丝绸之路与文明交流", "近代城市社会变迁", "明清赋役制度研究", "口述史与记忆研究", "科技史与知识传播", "考古发现与断代方法", "环境史与灾害应对", "全球史视野下的中国"],
  理学: ["量子信息与量子计算", "凝聚态物理中的拓扑相", "机器学习的统计基础", "生物大分子结构解析", "极端天气的成因机制", "深空探测与天体演化", "催化材料的分子设计", "数论中的解析方法"],
  工学: ["智能制造与数字孪生", "大模型推理加速", "新型电力系统与储能", "高性能结构材料", "自动驾驶感知与决策", "工业软件自主可控", "碳捕集与封存工程", "6G 通信关键技术"],
  农学: ["种质资源保护与利用", "智慧农业与精准施肥", "作物抗逆性遗传改良", "土壤健康与耕地保育", "畜禽疫病防控技术", "农产品质量安全溯源", "设施园艺环境调控", "农业面源污染治理"],
  医学: ["肿瘤免疫治疗进展", "慢性病管理与分级诊疗", "医学影像人工智能辅助诊断", "抗菌药物合理使用", "罕见病诊疗与药物可及性", "公共卫生应急体系", "中医药现代化研究", "老年医学与失能照护"],
  管理学: ["知识管理与组织创新", "数字化转型的组织变革", "供应链协同与韧性", "创业生态系统构建", "人力资源数字化管理", "企业 ESG 信息披露", "平台企业竞争战略", "公共管理绩效评估"],
  艺术学: ["计算艺术与数字遗产", "非物质文化遗产保护", "当代影像艺术叙事", "传统工艺的当代转化", "音乐声学与演奏分析", "城市公共艺术介入", "设计驱动的社会创新", "美术馆策展实践"],
  交叉学科: ["生成式人工智能与知识图谱", "计算社会科学方法", "生物信息学与精准医疗", "科技伦理治理框架", "可持续发展目标评估", "数字孪生城市", "人机协同决策", "复杂系统与网络科学"]
};

const METHODS = ["实证分析", "案例研究", "田野调查", "文献计量", "实验设计", "建模仿真", "问卷调查", "深度访谈", "比较研究", "混合方法"];
const INSTITUTIONS = [
  "北方科技大学", "南方交通大学", "东部师范大学", "西部理工大学", "中原大学", "沿海财经大学",
  "江城大学", "山城理工学院", "滨海医科大学", "内陆农业大学", "云岭大学", "松江大学",
  "北方科技大学图书馆", "南方交通大学图书馆", "国家学科文献中心", "区域学术资源共享中心"
];
const SURNAMES = "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳".split("");
const GIVEN = ["文轩", "思远", "若溪", "明哲", "雨桐", "浩然", "静姝", "承宇", "и嘉", "怀瑾", "adalah", "知微", "行知", "清源", "ée砚", "лл", "мм", "нн"].filter((n) => /^[一-龥]{2}$/.test(n));
const GIVEN_NAMES = ["文轩", "思远", "若溪", "明哲", "雨桐", "浩然", "静姝", "承宇", "怀瑾", "知微", "行知", "清源", "砚秋", "松岩", "语彤", "书宁", "澜心", "亦航", "岭南", "海川", "文昭", "宁远", "启帆", "予安", "牧之", "允中", "以恒", "长风", "青禾", "望舒"];
const TITLES = ["教授", "副教授", "研究员", "副研究员", "特聘教授", "讲师", "高级工程师", "主任医师", "研究馆员"];

const EVENT_TYPES = ["conference", "competition", "salon", "forum", "seminar", "workshop"] as const;
const EVENT_TYPE_LABELS: Record<string, string> = {
  conference: "学术会议", competition: "学科竞赛", salon: "学术沙龙", forum: "学术论坛", seminar: "研讨会", workshop: "工作坊"
};
const FRONTIER_TYPES = ["conference", "report", "news", "standard", "trend"] as const;
const FRONTIER_TYPE_LABELS: Record<string, string> = {
  conference: "学术会议", report: "研究报告", news: "行业新闻", standard: "行业标准", trend: "前沿趋势"
};
const RESOURCE_TYPES = ["paper", "textbook", "reference", "video", "frontier"] as const;
const RESOURCE_TYPE_LABELS: Record<string, string> = {
  paper: "学术论文", textbook: "教材讲义", reference: "工具书/参考资料", video: "课程视频", frontier: "前沿资讯"
};

function assertLocalOnly() {
  if (env.NODE_ENV === "production") {
    throw new Error("seed-bulk-data 仅允许本地/测试环境执行，生产环境拒绝灌入演示数据。");
  }
}

// 可复现的伪随机（同一次生成结果稳定，便于问题复查）
let seed = 20260729;
function rand(): number {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function pick<T>(list: readonly T[]): T { return list[Math.floor(rand() * list.length)]; }
function pickInt(min: number, max: number): number { return min + Math.floor(rand() * (max - min + 1)); }
function personName(): string { return pick(SURNAMES) + pick(GIVEN_NAMES); }
function dateWithin(daysBack: number, daysForward: number): Date {
  const offset = pickInt(-daysBack, daysForward);
  const date = new Date();
  date.setDate(date.getDate() + offset);
  date.setHours(pickInt(8, 19), pick([0, 30]), 0, 0);
  return date;
}

async function insertChunked<T>(table: unknown, rows: T[], size = 400) {
  for (let index = 0; index < rows.length; index += size) {
    await db.insert(table as never).values(rows.slice(index, index + size) as never);
  }
}

// ============ 1. 学术活动：6 类型 × 13 学科，共 2000 条 ============
async function seedEvents(total: number) {
  const rows: typeof events.$inferInsert[] = [];
  const combos: { type: typeof EVENT_TYPES[number]; subject: Subject }[] = [];
  for (const type of EVENT_TYPES) for (const subject of SUBJECTS) combos.push({ type, subject });
  for (let index = 0; index < total; index += 1) {
    const { type, subject } = combos[index % combos.length];
    const topic = pick(SUBJECT_TOPICS[subject]);
    const host = personName();
    const institution = pick(INSTITUTIONS);
    const starts = dateWithin(120, 150);
    const ends = new Date(starts.getTime() + pickInt(2, 8) * 3600 * 1000);
    const label = EVENT_TYPE_LABELS[type];
    rows.push({
      title: `${subject}${label}：${topic}（第 ${pickInt(1, 24)} 期）`,
      eventType: type,
      subject,
      location: pick(["图书馆学术报告厅", "文science楼 301 报告厅", "行政楼多功能厅", "线上直播（腾讯会议）", "学院会议室 A", "国际交流中心", "图书馆研讨间 B2", "创新创业学院路演厅"]).replace("science", "理"),
      startsAt: starts,
      endsAt: ends,
      organizer: `${institution}·${subject}学科服务团队`,
      registrationUrl: null,
      isUpcoming: starts.getTime() > Date.now(),
      capacity: pick([30, 50, 80, 100, 120, 200, 300]),
      status: "published",
      description: `本次${label}聚焦「${topic}」，由${institution}${pick(TITLES)}${host}${type === "competition" ? "担任评审召集人" : "主讲"}。内容包括该方向的研究脉络梳理、${pick(METHODS)}在本领域的应用要点，以及面向研究生的选题与文献策略建议。${type === "workshop" ? "现场设有实操环节，请自带笔记本电脑。" : type === "competition" ? "参赛队伍请于开赛前完成报名与资格确认。" : "活动后设自由提问与交流环节。"}适合${subject}及相关交叉方向的师生参加。`
    });
  }
  await insertChunked(events, rows);
  return rows.length;
}

// ============ 2. 前沿动态：5 类型 × 13 学科，共 5000 条 ============
async function seedFrontier(total: number) {
  const rows: typeof frontierNews.$inferInsert[] = [];
  const combos: { type: typeof FRONTIER_TYPES[number]; subject: Subject }[] = [];
  for (const type of FRONTIER_TYPES) for (const subject of SUBJECTS) combos.push({ type, subject });
  for (let index = 0; index < total; index += 1) {
    const { type, subject } = combos[index % combos.length];
    const topic = pick(SUBJECT_TOPICS[subject]);
    const label = FRONTIER_TYPE_LABELS[type];
    const year = pick([2024, 2025, 2026]);
    const titleByType: Record<string, string> = {
      conference: `${year} 年${subject}${topic}国际学术会议在${pick(["北京", "上海", "南京", "武汉", "成都", "西安", "广州", "杭州"])}召开`,
      report: `《${subject}${topic}发展研究报告（${year}）》发布`,
      news: `${subject}领域${topic}取得阶段性进展`,
      standard: `${subject}${topic}相关技术规范（征求意见稿）公开征求意见`,
      trend: `${subject}前沿趋势：${topic}的${year}年度观察`
    };
    rows.push({
      title: `${titleByType[type]}（${pickInt(1, 999)}）`,
      subject,
      newsType: type,
      summary: `围绕${topic}梳理代表性成果、关键议题与可能影响，供${subject}方向师生参考。`,
      body: `### 概要\n\n${topic}近期受到${subject}学界持续关注。本${label}梳理了该方向的主要进展与争议点。\n\n### 主要内容\n\n1. **研究脉络**：该议题的既有研究集中在理论建构与${pick(METHODS)}两条路径上，近年逐步向实证检验与应用落地延伸。\n2. **关键议题**：包括概念界定的一致性、数据与方法的可比性，以及成果向实践转化的路径。\n3. **代表性观点**：不同团队在${pick(["评价指标", "分析框架", "适用边界", "数据来源"])}上仍存在分歧，需要更多跨机构的对照研究。\n\n### 对学科的影响\n\n对${subject}的课程设置、研究选题与资源建设均有参考价值，建议关注后续的方法学规范与数据共享进展。\n\n> 本条目为平台本地演示数据，正式运行时由学科馆员维护。`,
      sourceName: pick(["学科前沿观察", "学术动态汇编", "图书馆学科服务简报", "研究进展速览"]),
      sourceUrl: null,
      publishedAt: dateWithin(400, 0),
      hot: rand() > 0.88,
      status: "published"
    });
  }
  await insertChunked(frontierNews, rows);
  return rows.length;
}

// ============ 3. 专家学者：每学科 100 位，共 1300 位 ============
async function seedExperts(perSubject: number) {
  const rows: typeof experts.$inferInsert[] = [];
  for (const subject of SUBJECTS) {
    for (let index = 0; index < perSubject; index += 1) {
      const name = personName();
      const title = pick(TITLES);
      const institution = pick(INSTITUTIONS);
      const areas = Array.from(new Set([pick(SUBJECT_TOPICS[subject]), pick(SUBJECT_TOPICS[subject]), pick(SUBJECT_TOPICS[subject])]));
      const years = pickInt(4, 30);
      const publications = Array.from({ length: pickInt(3, 8) }, () => ({
        title: `${pick(areas)}的${pick(METHODS)}研究`,
        journal: `${subject}研究`,
        year: pickInt(2015, 2026)
      }));
      const projects = Array.from({ length: pickInt(2, 5) }, () => ({
        name: `${pick(areas)}关键问题研究`,
        source: pick(["国家自然科学基金", "国家社会科学基金", "省部级科研计划", "校级重点项目", "横向合作课题"]),
        year: pickInt(2018, 2026)
      }));
      rows.push({
        name,
        title,
        institution,
        subject,
        bio: `${name}，${institution}${title}，长期从事${areas.join("、")}等方向研究，具有约 ${years} 年研究与教学经历。主持或参与各类科研项目 ${projects.length} 项，发表学术论文 ${publications.length + pickInt(5, 40)} 篇，主要采用${pick(METHODS)}与${pick(METHODS)}相结合的研究路径。承担${subject}相关本科与研究生课程，并参与图书馆学科服务与文献资源建设咨询工作。`,
        researchAreas: areas,
        avatarUrl: null,
        email: `expert${rows.length + 1}@example.edu.cn`,
        phone: null,
        office: `${pick(["文", "理", "工", "综合"])}科楼 ${pickInt(1, 9)}0${pickInt(1, 9)} 室`,
        publications,
        projects,
        influenceScore: pickInt(60, 99),
        isActive: true,
        verified: true
      });
    }
  }
  await insertChunked(experts, rows);
  return rows.length;
}

// ============ 4. 学科资源：5 类型 × 13 学科，共 5000 条 ============
async function seedResources(total: number) {
  const rows: typeof resources.$inferInsert[] = [];
  const combos: { type: typeof RESOURCE_TYPES[number]; subject: Subject }[] = [];
  for (const type of RESOURCE_TYPES) for (const subject of SUBJECTS) combos.push({ type, subject });
  for (let index = 0; index < total; index += 1) {
    const { type, subject } = combos[index % combos.length];
    const topic = pick(SUBJECT_TOPICS[subject]);
    const label = RESOURCE_TYPE_LABELS[type];
    const author = personName();
    const year = pickInt(2016, 2026);
    const titleByType: Record<string, string> = {
      paper: `${topic}的${pick(METHODS)}研究`,
      textbook: `${subject}${topic}导论（第 ${pickInt(1, 5)} 版）`,
      reference: `${subject}${topic}研究手册与数据指南`,
      video: `${subject}公开课：${topic}专题（共 ${pickInt(6, 24)} 讲）`,
      frontier: `${topic}最新研究动态综述`
    };
    rows.push({
      title: `${titleByType[type]}（${pickInt(1, 999)}）`,
      subject,
      resourceType: type,
      author: `${author} 等`,
      sourceName: pick(INSTITUTIONS),
      description: `本${label}围绕${topic}展开，系统梳理该方向的基本概念、研究脉络与${pick(METHODS)}要点，并结合${subject}的学科特点讨论其适用条件与局限。适合${pick(["本科高年级", "硕士研究生", "博士研究生", "青年教师"])}作为${pick(["课程参考", "选题准备", "文献综述", "方法学习"])}材料使用。`,
      tags: [subject, label, topic.slice(0, 8)],
      publicationYear: year,
      citations: pickInt(0, 480),
      url: null,
      coverImage: null,
      rightsStatus: "official_link_only",
      metadata: { localDemo: true, typeLabel: label },
      status: "published"
    });
  }
  await insertChunked(resources, rows);
  return rows.length;
}

async function main() {
  assertLocalOnly();
  const mode = process.argv[2] ?? "all";
  const summary: Record<string, number> = {};

  if (mode === "all" || mode === "clean") {
    // 清掉上一次生成的测试米，避免重复灌入（真实期刊数据不在此表，不受影响）
    await db.execute(sql`DELETE FROM registrations WHERE event_id IN (SELECT id FROM events WHERE organizer LIKE '%学科服务团队%')`);
    await db.execute(sql`DELETE FROM events WHERE organizer LIKE '%学科服务团队%'`);
    await db.execute(sql`DELETE FROM frontier_news WHERE source_name IN ('学科前沿观察','学术动态汇编','图书馆学科服务简报','研究进展速览')`);
    await db.execute(sql`DELETE FROM experts WHERE email LIKE 'expert%@example.edu.cn'`);
    await db.execute(sql`DELETE FROM resources WHERE JSON_EXTRACT(metadata, '$.localDemo') = true`);
    if (mode === "clean") { console.log("已清理旧测试数据"); await pool.end(); return; }
  }

  summary.events = await seedEvents(2000);
  summary.frontier = await seedFrontier(5000);
  summary.experts = await seedExperts(100);
  summary.resources = await seedResources(5000);

  console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
  await pool.end();
}

main().catch((error) => { console.error(error); process.exit(1); });
