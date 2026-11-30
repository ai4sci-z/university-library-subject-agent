import { subjects, type Subject } from "@/lib/constants";

export interface JournalItem {
  id: string;
  name: string;
  englishName: string;
  issn: string;
  eissn?: string;
  subject: Subject;
  publisher: string;
  period: string;
  language: string;
  direction: string;
  isCore: boolean;
  reviewCycle: string;
  acceptanceNote: string;
  pitfallNote: string;
  officialUrl?: string;
  submissionUrl?: string;
  authorGuidelinesUrl?: string;
  scope?: string;
  indexingInfo?: string;
  openAccessPolicy?: string;
  journalAccessMode?: "open_access" | "hybrid" | "subscription" | "unknown";
  licenseName?: string;
  licenseUrl?: string;
  accessNote?: string;
  latestIssueLabel?: string;
  latestIssuePublishedAt?: string;
  latestIssueUrl?: string;
  latestIssueContents?: Array<{ title: string; authors?: string; landingUrl: string; access: "open" | "restricted" | "unknown" }>;
  metadataSourceName?: string;
  metadataSourceUrl?: string;
  rightsNote?: string;
  metadataVerifiedAt?: string;
}

type JournalSeed = Pick<JournalItem, "name" | "publisher" | "period" | "direction">;

const catalog: Record<Subject, JournalSeed[]> = {
  哲学: [
    { name: "Mind", publisher: "Oxford University Press", period: "季刊", direction: "形而上学、心灵哲学与伦理学" },
    { name: "Nous", publisher: "Wiley", period: "季刊", direction: "分析哲学、认识论与语言哲学" },
    { name: "The Journal of Philosophy", publisher: "Journal of Philosophy Inc.", period: "月刊", direction: "哲学综合研究" },
    { name: "The Philosophical Review", publisher: "Duke University Press", period: "季刊", direction: "哲学理论前沿" }
  ],
  经济学: [
    { name: "Quarterly Journal of Economics", publisher: "Oxford University Press", period: "季刊", direction: "经济学综合研究" },
    { name: "American Economic Review", publisher: "American Economic Association", period: "月刊", direction: "经济理论与实证研究" },
    { name: "Econometrica", publisher: "Econometric Society", period: "双月刊", direction: "计量经济学与经济理论" },
    { name: "Journal of Political Economy", publisher: "University of Chicago Press", period: "月刊", direction: "政治经济学与宏微观理论" }
  ],
  法学: [
    { name: "Harvard Law Review", publisher: "Harvard Law Review Association", period: "月刊", direction: "法学综合评论" },
    { name: "Yale Law Journal", publisher: "Yale Law Journal Company", period: "8期/年", direction: "宪法、公共法与法理" },
    { name: "Stanford Law Review", publisher: "Stanford Law School", period: "6期/年", direction: "科技法、公共政策与法学理论" },
    { name: "Columbia Law Review", publisher: "Columbia Law Review Association", period: "8期/年", direction: "综合法学研究" }
  ],
  教育学: [
    { name: "Review of Educational Research", publisher: "AERA / SAGE", period: "季刊", direction: "教育研究综述" },
    { name: "American Educational Research Journal", publisher: "AERA / SAGE", period: "双月刊", direction: "教育实证与理论研究" },
    { name: "Educational Researcher", publisher: "AERA / SAGE", period: "9期/年", direction: "教育研究重要发现" },
    { name: "Computers & Education", publisher: "Elsevier", period: "月刊", direction: "教育技术与学习科学" }
  ],
  文学: [
    { name: "PMLA", publisher: "Modern Language Association", period: "5期/年", direction: "文学与语言研究" },
    { name: "New Literary History", publisher: "Johns Hopkins University Press", period: "季刊", direction: "文学理论与批评" },
    { name: "Comparative Literature", publisher: "Duke University Press", period: "季刊", direction: "比较文学" },
    { name: "Critical Inquiry", publisher: "University of Chicago Press", period: "季刊", direction: "文学理论与文化批评" }
  ],
  历史学: [
    { name: "American Historical Review", publisher: "Oxford University Press", period: "5期/年", direction: "历史学综合研究" },
    { name: "Past & Present", publisher: "Oxford University Press", period: "季刊", direction: "社会史与全球史" },
    { name: "Journal of Modern History", publisher: "University of Chicago Press", period: "季刊", direction: "近现代史" },
    { name: "History and Theory", publisher: "Wiley", period: "季刊", direction: "史学理论" }
  ],
  理学: [
    { name: "Nature", publisher: "Springer Nature", period: "周刊", direction: "自然科学综合研究" },
    { name: "Science", publisher: "AAAS", period: "周刊", direction: "科学综合研究" },
    { name: "PNAS", publisher: "National Academy of Sciences", period: "周刊", direction: "综合科学研究" },
    { name: "Physical Review Letters", publisher: "American Physical Society", period: "周刊", direction: "物理学快报" }
  ],
  工学: [
    { name: "IEEE TPAMI", publisher: "IEEE", period: "月刊", direction: "计算机视觉、模式识别与机器智能" },
    { name: "IEEE Transactions on Industrial Electronics", publisher: "IEEE", period: "月刊", direction: "工业电子与控制" },
    { name: "Advanced Engineering Materials", publisher: "Wiley", period: "月刊", direction: "先进工程材料" },
    { name: "Nature Electronics", publisher: "Springer Nature", period: "月刊", direction: "电子工程前沿" }
  ],
  农学: [
    { name: "Field Crops Research", publisher: "Elsevier", period: "月刊", direction: "作物科学" },
    { name: "Agricultural Systems", publisher: "Elsevier", period: "月刊", direction: "农业系统与可持续发展" },
    { name: "Theoretical and Applied Genetics", publisher: "Springer Nature", period: "月刊", direction: "作物遗传育种" },
    { name: "Food Chemistry", publisher: "Elsevier", period: "半月刊", direction: "食品科学与农产品质量" }
  ],
  医学: [
    { name: "New England Journal of Medicine", publisher: "Massachusetts Medical Society", period: "周刊", direction: "临床医学综合研究" },
    { name: "The Lancet", publisher: "Elsevier", period: "周刊", direction: "医学综合与全球健康" },
    { name: "JAMA", publisher: "American Medical Association", period: "周刊", direction: "临床医学与卫生政策" },
    { name: "BMJ", publisher: "BMJ Publishing Group", period: "周刊", direction: "循证医学与公共卫生" }
  ],
  管理学: [
    { name: "Academy of Management Journal", publisher: "Academy of Management", period: "双月刊", direction: "管理学实证研究" },
    { name: "Academy of Management Review", publisher: "Academy of Management", period: "季刊", direction: "管理理论综述" },
    { name: "Management Science", publisher: "INFORMS", period: "月刊", direction: "管理科学与运筹" },
    { name: "MIS Quarterly", publisher: "MISQ", period: "季刊", direction: "信息系统管理" }
  ],
  艺术学: [
    { name: "The Art Bulletin", publisher: "College Art Association", period: "季刊", direction: "艺术史研究" },
    { name: "October", publisher: "MIT Press", period: "季刊", direction: "现代艺术与批评理论" },
    { name: "Journal of Aesthetics and Art Criticism", publisher: "Oxford University Press", period: "季刊", direction: "美学与艺术哲学" },
    { name: "Design Issues", publisher: "MIT Press", period: "季刊", direction: "设计理论与设计史" }
  ],
  交叉学科: [
    { name: "Nature Human Behaviour", publisher: "Springer Nature", period: "月刊", direction: "行为科学交叉研究" },
    { name: "Science Advances", publisher: "AAAS", period: "连续出版", direction: "开放获取跨学科研究" },
    { name: "PNAS Nexus", publisher: "Oxford University Press", period: "连续出版", direction: "跨学科综合研究" },
    { name: "PLOS ONE", publisher: "Public Library of Science", period: "连续出版", direction: "开放获取跨学科研究" }
  ]
};

const issnByName: Record<string, string> = {
  "Mind": "0026-4423",
  "Nous": "0029-4624",
  "The Journal of Philosophy": "0022-362X",
  "The Philosophical Review": "0031-8108",
  "Quarterly Journal of Economics": "0033-5533",
  "American Economic Review": "0002-8282",
  "Econometrica": "0012-9682",
  "Journal of Political Economy": "0022-3808",
  "Harvard Law Review": "0017-811X",
  "Yale Law Journal": "0044-0094",
  "Stanford Law Review": "0038-9765",
  "Columbia Law Review": "0010-1958",
  "Review of Educational Research": "0034-6543",
  "American Educational Research Journal": "0002-8312",
  "Educational Researcher": "0013-189X",
  "Computers & Education": "0360-1315",
  "PMLA": "0030-8129",
  "New Literary History": "0028-6087",
  "Comparative Literature": "0010-4124",
  "Critical Inquiry": "0093-1896",
  "American Historical Review": "0002-8762",
  "Past & Present": "0031-2746",
  "Journal of Modern History": "0022-2801",
  "History and Theory": "0018-2656",
  "Nature": "0028-0836",
  "Science": "0036-8075",
  "PNAS": "0027-8424",
  "Physical Review Letters": "0031-9007",
  "IEEE TPAMI": "0162-8828",
  "IEEE Transactions on Industrial Electronics": "0278-0046",
  "Advanced Engineering Materials": "1438-1656",
  "Nature Electronics": "2520-1131",
  "Field Crops Research": "0378-4290",
  "Agricultural Systems": "0308-521X",
  "Theoretical and Applied Genetics": "0040-5752",
  "Food Chemistry": "0308-8146",
  "New England Journal of Medicine": "0028-4793",
  "The Lancet": "0140-6736",
  "JAMA": "0098-7484",
  "BMJ": "0959-8138",
  "Academy of Management Journal": "0001-4273",
  "Academy of Management Review": "0363-7425",
  "Management Science": "0025-1909",
  "MIS Quarterly": "0276-7783",
  "The Art Bulletin": "0004-3079",
  "October": "0162-2870",
  "Journal of Aesthetics and Art Criticism": "0021-8529",
  "Design Issues": "0747-9360",
  "Nature Human Behaviour": "2397-3374",
  "Science Advances": "2375-2548",
  "PNAS Nexus": "2752-6542",
  "PLOS ONE": "1932-6203"
};

const reviewCycles = ["4–8周", "6–12周", "2–4个月", "3–6个月"] as const;

export const journals: JournalItem[] = subjects.flatMap((subject, subjectIndex) =>
  catalog[subject].map((item, journalIndex) => ({
    ...item,
    id: `journal-${String(subjectIndex * 4 + journalIndex + 1).padStart(3, "0")}`,
    englishName: item.name,
    issn: issnByName[item.name],
    subject,
    language: "英文",
    isCore: true,
    reviewCycle: reviewCycles[(subjectIndex + journalIndex) % reviewCycles.length],
    acceptanceNote: journalIndex % 2 === 0 ? "重视问题意识、理论贡献与方法透明度" : "选题契合度和论证完整性是关键",
    pitfallNote: journalIndex % 2 === 0 ? "投稿前核对栏目范围、篇幅和数据开放政策" : "避免一稿多投，并严格执行匿名审稿格式"
  }))
);
