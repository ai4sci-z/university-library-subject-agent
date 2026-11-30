import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("平台评价发布、精选、点赞与软撤回形成带并发守卫的真实数据库闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "写型评价测试只能运行在 subject_agent_test");
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `platform-review-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 983_101, name: "评价管理员", role: "admin" }, authMethod: "local", requestId: `${marker}-admin`, clientAddressHash: "review-admin" });
  const userA = appRouter.createCaller({ user: { id: 983_102, name: "评价用户甲", role: "user" }, authMethod: "local", requestId: `${marker}-a`, clientAddressHash: "review-a" });
  const userB = appRouter.createCaller({ user: { id: 983_103, name: "评价用户乙", role: "user" }, authMethod: "local", requestId: `${marker}-b`, clientAddressHash: "review-b" });
  const expert = appRouter.createCaller({ user: { id: 983_104, name: "评价专家", role: "expert" }, authMethod: "local", requestId: `${marker}-expert`, clientAddressHash: "review-expert" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public`, clientAddressHash: "review-public" });
  const reviewIds: number[] = [];
  const notificationFaultTable = `notifications_review_fault_${Date.now()}`;
  const likesFaultTable = `review_likes_fault_${Date.now()}`;
  let notificationTableRenamed = false;
  let likesTableRenamed = false;
  const restoreFaultTables = async () => {
    if (notificationTableRenamed) {
      await db.execute(orm.sql.raw(`RENAME TABLE \`${notificationFaultTable}\` TO \`notifications\``));
      notificationTableRenamed = false;
    }
    if (likesTableRenamed) {
      await db.execute(orm.sql.raw(`RENAME TABLE \`${likesFaultTable}\` TO \`review_likes\``));
      likesTableRenamed = false;
    }
  };
  t.after(async () => {
    await restoreFaultTables();
    if (reviewIds.length) await db.delete(schema.reviewLikes).where(orm.inArray(schema.reviewLikes.reviewId, reviewIds));
    if (reviewIds.length) await db.delete(schema.userReviews).where(orm.inArray(schema.userReviews.id, reviewIds));
    await db.delete(schema.notifications).where(orm.inArray(schema.notifications.userId, [983_102, 983_103]));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });

  await assert.rejects(userA.reviews.submit({ rating: 5, content: "x".repeat(301) }), /too_big|300/);
  await assert.rejects(userA.reviews.submit({ rating: 5, content: "正常内容", status: "published" } as never), /unrecognized|status|Unrecognized/);
  const created = await userA.reviews.submit({ rating: 5, content: marker });
  reviewIds.push(created.id);

  assert.equal((await publicCaller.reviews.featured()).items.some((item) => Number(item.id) === created.id), false, "待审核评价不得公开");
  await assert.rejects(userB.reviews.like({ id: created.id }), /仅已发布|CONFLICT/);
  await assert.rejects(userA.reviews.approve({ id: created.id }), /FORBIDDEN|管理员/);
  await assert.rejects(expert.reviews.feature({ id: created.id, featured: true }), /FORBIDDEN|管理员/);
  await assert.rejects(userA.reviews.remove({ id: created.id }), /FORBIDDEN|管理员/);
  await assert.rejects(admin.reviews.feature({ id: created.id, featured: true }), /仅已发布|CONFLICT/);

  // 主事务先提交，通知后置且容错：通知表故障不能把已成功审核伪装成接口失败。
  await db.execute(orm.sql.raw(`RENAME TABLE \`notifications\` TO \`${notificationFaultTable}\``));
  notificationTableRenamed = true;
  const [approvalA, approvalB] = await Promise.allSettled([
    admin.reviews.approve({ id: created.id }),
    admin.reviews.approve({ id: created.id })
  ]);
  assert.equal([approvalA, approvalB].filter((result) => result.status === "fulfilled").length, 1, "并发审核只能成功一次");
  assert.equal([approvalA, approvalB].filter((result) => result.status === "rejected").length, 1);
  await restoreFaultTables();
  const [approved] = await db.select().from(schema.userReviews).where(orm.eq(schema.userReviews.id, created.id));
  assert.equal(approved?.status, "published", "通知写入失败不得回滚或遮蔽审核主事务");
  assert.equal((await publicCaller.reviews.featured()).items.some((item) => Number(item.id) === created.id), false, "已发布但未精选仍不得出现在精选接口");

  const [featureA, featureB] = await Promise.allSettled([
    admin.reviews.feature({ id: created.id, featured: true }),
    admin.reviews.feature({ id: created.id, featured: true })
  ]);
  assert.equal([featureA, featureB].filter((result) => result.status === "fulfilled").length, 1, "并发精选只能成功一次");
  assert.equal((await publicCaller.reviews.featured()).items.filter((item) => Number(item.id) === created.id).length, 1);
  const publicItem = (await publicCaller.reviews.featured()).items.find((item) => Number(item.id) === created.id)!;
  assert.deepEqual(Object.keys(publicItem).sort(), ["content", "createdAt", "id", "likes", "rating", "userName"].sort(), "公开 DTO 必须裁剪内部状态与用户编号");

  const likeResults = await Promise.allSettled([
    userB.reviews.like({ id: created.id }),
    userB.reviews.like({ id: created.id })
  ]);
  assert.equal(likeResults.filter((result) => result.status === "fulfilled").length, 1, "同一用户并发点赞只能成功一次");
  assert.equal(likeResults.filter((result) => result.status === "rejected").length, 1);
  const [liked] = await db.select().from(schema.userReviews).where(orm.eq(schema.userReviews.id, created.id));
  assert.equal(liked?.likes, 1);
  assert.equal(Number((await db.select({ value: orm.count() }).from(schema.reviewLikes).where(orm.eq(schema.reviewLikes.reviewId, created.id)))[0]?.value ?? 0), 1);

  // 非唯一约束类数据库故障也只返回稳定业务文案，不能泄露表名、SQL 或驱动细节。
  await db.execute(orm.sql.raw(`RENAME TABLE \`review_likes\` TO \`${likesFaultTable}\``));
  likesTableRenamed = true;
  const rawFailure = await userA.reviews.like({ id: created.id }).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(rawFailure instanceof Error);
  assert.match(rawFailure.message, /点赞写入失败，请稍后重试/);
  assert.doesNotMatch(rawFailure.message, /review_likes|INSERT|SELECT|SQL|ER_NO_SUCH_TABLE/i);
  await restoreFaultTables();
  const [afterFault] = await db.select().from(schema.userReviews).where(orm.eq(schema.userReviews.id, created.id));
  assert.equal(afterFault?.likes, 1, "点赞明细写入故障时计数必须保持原值");

  await db.execute(orm.sql.raw(`RENAME TABLE \`notifications\` TO \`${notificationFaultTable}\``));
  notificationTableRenamed = true;
  const [archiveA, archiveB] = await Promise.allSettled([
    admin.reviews.remove({ id: created.id }),
    admin.reviews.remove({ id: created.id })
  ]);
  assert.equal([archiveA, archiveB].filter((result) => result.status === "fulfilled").length, 1, "并发撤回只能成功一次");
  await restoreFaultTables();
  const [archived] = await db.select().from(schema.userReviews).where(orm.eq(schema.userReviews.id, created.id));
  assert.equal(archived?.status, "archived");
  assert.equal(archived?.isFeatured, false);
  assert.equal(archiveA.status === "fulfilled" || archiveB.status === "fulfilled", true, "通知写入故障不得遮蔽撤回主事务的成功结果");
  assert.equal(archived?.likes, 1, "软撤回必须保留点赞计数");
  assert.equal(Number((await db.select({ value: orm.count() }).from(schema.reviewLikes).where(orm.eq(schema.reviewLikes.reviewId, created.id)))[0]?.value ?? 0), 1, "软撤回必须保留点赞明细");
  assert.equal((await publicCaller.reviews.featured()).items.some((item) => Number(item.id) === created.id), false);
  await assert.rejects(userA.reviews.like({ id: created.id }), /仅已发布|CONFLICT/);
  await assert.rejects(admin.reviews.approve({ id: created.id }), /已撤回|CONFLICT/);

  const audits = await db.select().from(schema.auditLogs).where(orm.and(
    orm.eq(schema.auditLogs.targetType, "user_review"), orm.eq(schema.auditLogs.targetId, String(created.id))
  ));
  assert.deepEqual(audits.map((row) => row.action).sort(), ["review.approve", "review.archive", "review.feature"].sort());
  const archiveAudit = audits.find((row) => row.action === "review.archive")!;
  assert.equal((archiveAudit.afterValue as { status?: string } | null)?.status, "archived", "审计 after 必须来自真实回读行");
  assert.equal((archiveAudit.afterValue as { isFeatured?: boolean } | null)?.isFeatured, false);
});
