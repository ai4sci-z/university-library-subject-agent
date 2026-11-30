export const subjects = [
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
] as const;

export const resourceTypes = [
  { value: "paper", label: "学术成果" },
  { value: "textbook", label: "教材教参" },
  { value: "video", label: "网课视频" },
  { value: "frontier", label: "前沿动态" },
  { value: "reference", label: "学术著作" }
] as const;

export type Subject = (typeof subjects)[number];
export type UserRole = "guest" | "user" | "expert" | "admin";
