import { subjects, type Subject } from "@/lib/constants";

export const frontierTypes = ["全部", "学术会议", "研究报告", "行业新闻", "行业标准", "前沿趋势"] as const;
export type FrontierType = Exclude<(typeof frontierTypes)[number], "全部">;

export interface FrontierItem {
  id: string;
  subject: Subject;
  type: FrontierType;
  title: string;
  source: string;
  date: string;
  summary: string;
  highlights: string[];
  sourceUrl?: string;
  author?: string;
  body?: string;
  officialDocumentUrl?: string;
  documentNumber?: string;
  versionLabel?: string;
  issuingBody?: string;
  effectiveAt?: string;
  methodology?: string;
  dataSources?: string[];
  relatedEventTitle?: string;
  relatedEventUrl?: string;
  correctionNotice?: string;
  evidenceSources?: string[];
  rightsNote?: string;
  metadataVerifiedAt?: string;
}

const subjectTopics: Record<Subject, string> = {
  哲学: "技术哲学、人工智能伦理与数字社会",
  经济学: "数字经济、平台治理与产业创新",
  法学: "数据法治、算法规制与科技伦理",
  教育学: "教育数字化、学习科学与智能评价",
  文学: "数字人文、计算批评与文化传播",
  历史学: "数字史学、文化记忆与文献整理",
  理学: "量子科技、基础科学与复杂系统",
  工学: "智能制造、可信计算与工程创新",
  农学: "智慧农业、种质资源与粮食安全",
  医学: "循证医学、健康数据与精准诊疗",
  管理学: "知识管理、组织创新与智能决策",
  艺术学: "计算艺术、数字遗产与创意设计",
  交叉学科: "生成式人工智能、知识图谱与科研创新"
};

const typeSources: Record<FrontierType, string> = {
  学术会议: "国际学术会议观察",
  研究报告: "高校联合研究报告",
  行业新闻: "学科前沿编辑部",
  行业标准: "国家标准与行业规范动态",
  前沿趋势: "全球科研趋势监测"
};

export const frontierItems: FrontierItem[] = subjects.flatMap((subject, subjectIndex) =>
  frontierTypes.slice(1).map((type, typeIndex) => {
    const realType = type as FrontierType;
    const serial = subjectIndex * 5 + typeIndex + 1;
    return {
      id: `frontier-${String(serial).padStart(3, "0")}`,
      subject,
      type: realType,
      title: `${subject}${realType}：2026 年度值得关注的研究方向`,
      source: typeSources[realType],
      date: `2026-07-${String(10 + ((subjectIndex + typeIndex) % 18)).padStart(2, "0")}`,
      summary: `围绕${subjectTopics[subject]}梳理近期代表性成果、关键议题和可能影响，为选题研判与资源跟踪提供线索。`,
      highlights: [
        `${subjectTopics[subject]}成为跨机构合作的重要议题`,
        "开放数据、可复现研究和可信评价受到持续关注",
        "建议结合权威数据库与原始文献进一步核验"
      ]
    };
  })
);
