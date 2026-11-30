import { and, eq } from "drizzle-orm";
import { db } from "./client.js";
import { notifications } from "./schema.js";

// 通知属于辅助信息：写入失败不应阻断审批、回复等主业务流程。
//
// 归并规则：同一用户、同一类型、同一标题的**未读**通知只保留一条。
// 之前每回复一次就插一行，用户几天没登录就攒下「反馈已回复 ×30」刷屏，
// 徽标数字大到失真（62），面板里全是重复文案——通知的意义被噪声淹没。
// 归并后：已有未读同类通知时，改为把它顶到最新（时间刷新、内容更新），
// 未读数最多 +1，一类事永远只占一行。已读的历史通知不受影响。
export async function notifyUser(
  userId: number | null | undefined,
  title: string,
  content: string,
  notificationType = "system"
) {
  if (!userId) return;
  try {
    const [existing] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(
        eq(notifications.userId, userId),
        eq(notifications.title, title),
        eq(notifications.notificationType, notificationType),
        eq(notifications.read, false)
      ))
      .limit(1);
    if (existing) {
      await db
        .update(notifications)
        .set({ content, createdAt: new Date() })
        .where(eq(notifications.id, existing.id));
      return;
    }
    await db.insert(notifications).values({ userId, title, content, notificationType });
  } catch {
    // 忽略通知写入失败
  }
}
