export type UserActionKind = "收藏资源" | "报名活动" | "投稿评价" | "专家咨询" | "关注专家" | "浏览记录";

export interface UserActionRecord {
  id: string;
  kind: UserActionKind;
  title: string;
  module: string;
  status: string;
  time: string;
}

const STORAGE_KEY = "library-subject-agent-actions";

export function readUserActions(): UserActionRecord[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as UserActionRecord[]) : [];
  } catch {
    return [];
  }
}

export function addUserAction(record: Omit<UserActionRecord, "id" | "time">): UserActionRecord {
  const fullRecord: UserActionRecord = {
    ...record,
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    time: new Date().toLocaleString("zh-CN", { hour12: false })
  };
  const nextRecords = [fullRecord, ...readUserActions()].slice(0, 30);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(nextRecords));
  } catch {
    // file:// 或隐私模式下可能无法写 localStorage；静态演示不阻塞页面。
  }
  return fullRecord;
}

export function actionsByKind(kind: UserActionKind) {
  return readUserActions().filter((record) => record.kind === kind);
}
