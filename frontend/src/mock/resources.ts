import { subjects, type Subject } from "@/lib/constants";

export interface ResourceItem {
  id: string;
  title: string;
  author: string;
  type: "paper" | "textbook" | "reference" | "video" | "frontier";
  subject: Subject;
  description: string;
  year: number;
  citations: number;
  tags: string[];
}

const subjectTopics: Record<Subject, string> = {
  哲学: "人工智能伦理与技术哲学",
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

const typeMeta: Record<ResourceItem["type"], { label: string; suffix: string }> = {
  paper: { label: "学术成果", suffix: "研究进展与方法评述" },
  textbook: { label: "教材教参", suffix: "课程教学与学习指南" },
  reference: { label: "学术著作", suffix: "理论基础与实践体系" },
  video: { label: "网课视频", suffix: "公开课与案例讲解" },
  frontier: { label: "前沿动态", suffix: "年度趋势与关键问题" }
};

export const resources: ResourceItem[] = subjects.flatMap((subject, subjectIndex) =>
  (Object.entries(typeMeta) as [ResourceItem["type"], { label: string; suffix: string }][]).map(([type, meta], typeIndex) => ({
    id: `res-${String(subjectIndex + 1).padStart(2, "0")}-${type}`,
    title: `${subjectTopics[subject]}：${meta.suffix}`,
    author: `${subject}学科服务团队 · 高校图书馆`,
    type,
    subject,
    description: `围绕${subjectTopics[subject]}汇集${meta.label}，提供摘要、主题词、来源信息和相关资源推荐。`,
    year: typeIndex < 2 ? 2026 : 2025,
    citations: 32 + subjectIndex * 11 + typeIndex * 7,
    tags: [subject, subjectTopics[subject].split("与")[0], meta.label]
  }))
);
