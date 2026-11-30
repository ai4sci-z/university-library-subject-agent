import { and, eq, inArray, sql } from "drizzle-orm";
import type { db } from "../db/client.js";
import { events, registrations } from "../db/schema.js";

type Event = typeof events.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function sameDate(left: Date | null, right: Date | null) {
  return left?.getTime() === right?.getTime();
}

export async function notifyEventChange(tx: Transaction, before: Event, after: Event) {
  const wasPublic = before.status === "published", nowPublic = after.status === "published";
  const withdrew = wasPublic && !nowPublic;
  const restored = !wasPublic && nowPublic;
  const changed = wasPublic && nowPublic && (
    before.title !== after.title || before.location !== after.location || before.changeNotice !== after.changeNotice
    || !sameDate(before.startsAt, after.startsAt) || !sameDate(before.endsAt, after.endsAt)
    || !sameDate(before.registrationDeadline, after.registrationDeadline)
  );
  if (!withdrew && !restored && !changed) return;
  const publicTitle = withdrew ? before.title : after.title;
  const title = withdrew ? "已报名活动已下架" : restored ? "已报名活动恢复发布" : "已报名活动信息变更";
  const time = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).format(after.startsAt);
  const content = withdrew
    ? `「${publicTitle}」已下架，报名记录保留。后续安排请联系主办方。`
    : `「${publicTitle}」${restored ? "已恢复发布" : "的信息已更新"}。活动时间：${time}（北京时间）；地点：${after.location}。${after.changeNotice ? `变更说明：${after.changeNotice}。` : ""}请在个人中心核对最新安排。`;
  // Same event lock as enrollment/review. One set-based write stays atomic with the change,
  // without fetching a university-sized recipient list into process memory.
  await tx.execute(sql`insert into notifications (user_id, title, content, notification_type)
    select ${registrations.userId}, ${title}, ${content}, 'event' from ${registrations}
    where ${and(eq(registrations.eventId, after.id), inArray(registrations.status, ["pending", "approved"]))}`);
}
