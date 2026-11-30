import { subjects, type Subject } from "@/lib/constants";

export interface ExpertItem {
  id: string;
  name: string;
  title: string;
  institution: string;
  subject: Subject;
  researchAreas: string[];
  influence: number;
  papers?: number;
  projects?: number;
  consultations?: number;
  bio?: string;
  avatarUrl?: string;
  verified?: boolean;
  residencyStatus?: "bound" | "claimed_pending_review" | "public_unclaimed";
  consultationAvailable?: boolean;
  institutionHomepageUrl?: string;
  academicHomepageUrl?: string;
  profileSourceName?: string;
  profileSourceUrl?: string;
  rightsNote?: string;
  metadataVerifiedAt?: string;
}

const profiles: Record<Subject, { name: string; institution: string; areas: string[] }> = {
  哲学: { name: "周明远", institution: "北京大学", areas: ["技术哲学", "人工智能伦理"] },
  经济学: { name: "李文博", institution: "复旦大学", areas: ["数字经济", "平台治理"] },
  法学: { name: "陈思衡", institution: "中国政法大学", areas: ["数据法", "算法规制"] },
  教育学: { name: "赵清华", institution: "北京师范大学", areas: ["智能教育", "学习分析"] },
  文学: { name: "孙若溪", institution: "南京大学", areas: ["数字人文", "中国现当代文学"] },
  历史学: { name: "吴承志", institution: "武汉大学", areas: ["数字史学", "历史文献学"] },
  理学: { name: "何静川", institution: "中国科学技术大学", areas: ["量子信息", "复杂系统"] },
  工学: { name: "郑一帆", institution: "清华大学", areas: ["可信人工智能", "智能制造"] },
  农学: { name: "林禾", institution: "中国农业大学", areas: ["智慧农业", "种质资源"] },
  医学: { name: "郭晓云", institution: "北京协和医学院", areas: ["循证医学", "医学信息学"] },
  管理学: { name: "罗知行", institution: "浙江大学", areas: ["知识管理", "组织创新"] },
  艺术学: { name: "唐可心", institution: "中央美术学院", areas: ["数字艺术", "文化遗产"] },
  交叉学科: { name: "张立群", institution: "北京大学", areas: ["人工智能", "知识图谱", "数字人文"] }
};

const secondaryNames = ["袁嘉言","许知行","韩若宁","程远舟","沈清和","顾文澜","陆景川","秦思远","叶禾安","宋知微","孟启明","夏予墨","方承宇"];

export const experts: ExpertItem[] = subjects.flatMap((subject, subjectIndex) => {
  const profile = profiles[subject];
  return [
    {
      id: `expert-${String(subjectIndex * 2 + 1).padStart(3, "0")}`,
      name: profile.name,
      title: "教授 · 博士生导师",
      institution: profile.institution,
      subject,
      researchAreas: profile.areas,
      influence: 72 + ((subjectIndex * 5) % 25)
    },
    {
      id: `expert-${String(subjectIndex * 2 + 2).padStart(3, "0")}`,
      name: secondaryNames[subjectIndex],
      title: "研究员 · 博士生导师",
      institution: profile.institution,
      subject,
      researchAreas: [...profile.areas].reverse(),
      influence: 58 + ((subjectIndex * 7) % 29)
    }
  ];
});
