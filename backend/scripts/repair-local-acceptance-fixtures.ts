import { and, asc, eq, gt } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { env } from "../src/env.js";
import { events } from "../src/db/schema.js";

const FIXTURE_TITLE = "本地验收演示：学科学术资源协同交流";

function assertLocalOnly() {
  if (env.NODE_ENV === "production") {
    throw new Error("本地验收夹具修复只允许在 development/test 环境执行。");
  }
}

async function main() {
  assertLocalOnly();
  const now = new Date();
  const published = await db.select({
    id: events.id,
    startsAt: events.startsAt,
    registrationDeadline: events.registrationDeadline
  })
    .from(events)
    .where(eq(events.status, "published"))
    .orderBy(asc(events.startsAt));

  let repaired = 0;
  for (const event of published) {
    if (event.startsAt.getTime() <= now.getTime()) continue;
    const currentDeadline = event.registrationDeadline?.getTime() ?? 0;
    if (currentDeadline > now.getTime()) continue;

    const deadline = new Date(event.startsAt.getTime() - 3 * 24 * 60 * 60 * 1000);
    if (deadline.getTime() <= now.getTime()) continue;
    await db.update(events)
      .set({ registrationDeadline: deadline, isUpcoming: true })
      .where(eq(events.id, event.id));
    repaired += 1;
  }

  const [bookable] = await db.select({ id: events.id })
    .from(events)
    .where(and(
      eq(events.status, "published"),
      gt(events.startsAt, now),
      gt(events.registrationDeadline, now)
    ))
    .orderBy(asc(events.startsAt))
    .limit(1);

  let created = false;
  if (!bookable) {
    const startsAt = new Date(now.getTime() + 21 * 24 * 60 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 8 * 60 * 60 * 1000);
    const registrationDeadline = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    await db.insert(events).values({
      title: FIXTURE_TITLE,
      eventType: "forum",
      subject: "交叉学科",
      location: "本地验收会议室 / 线上会议",
      startsAt,
      endsAt,
      organizer: "高校图书馆学科服务部",
      officialUrl: "https://demo.local/events/acceptance",
      noticeUrl: "https://demo.local/events/acceptance/notice",
      registrationUrl: "https://demo.local/events/acceptance/register",
      registrationDeadline,
      participationNotes: "本地验收演示数据，仅用于验证报名、审核和个人中心状态闭环。",
      feeInfo: "免费",
      contactInfo: "library-demo@example.edu.cn",
      sourceName: "本地验收夹具",
      sourceUrl: "https://demo.local/events/acceptance",
      rightsNote: "仅限本地开发与验收，不代表真实活动安排。",
      metadataVerifiedAt: now,
      isUpcoming: true,
      capacity: 120,
      status: "published",
      description: "用于本地验收报名、管理员审核和个人中心状态展示的完整演示活动。"
    });
    created = true;
  }

  const [ready] = await db.select({ id: events.id, title: events.title, startsAt: events.startsAt, registrationDeadline: events.registrationDeadline })
    .from(events)
    .where(and(
      eq(events.status, "published"),
      gt(events.startsAt, new Date()),
      gt(events.registrationDeadline, new Date())
    ))
    .orderBy(asc(events.startsAt))
    .limit(1);

  console.log(JSON.stringify({ ok: Boolean(ready), repaired, created, readyEvent: ready ?? null }, null, 2));
  if (!ready) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "本地验收夹具修复失败");
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
