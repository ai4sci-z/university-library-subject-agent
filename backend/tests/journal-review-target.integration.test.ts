import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("期刊投稿评价以已发布期刊记录为权威，拒绝错配或不可见目标", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "期刊评价目标测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const userId = 997_401;
  const adminId = 997_402;
  let databaseId = 0;
  const reviewIds: number[] = [];

  t.after(async () => {
    if (reviewIds.length) await db.delete(schema.journalReviews).where(drizzle.inArray(schema.journalReviews.id, reviewIds));
    if (databaseId) await db.delete(schema.subjectDatabases).where(drizzle.eq(schema.subjectDatabases.id, databaseId));
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [userId, adminId]));
    await pool.end();
  });

  await db.insert(schema.users).values([
    { id: userId, name: `期刊评价用户-${marker}`, email: `${marker}-user@example.invalid`, role: "user" },
    { id: adminId, name: `期刊评价管理员-${marker}`, email: `${marker}-admin@example.invalid`, role: "admin" }
  ]);
  const [database] = await db.insert(schema.subjectDatabases).values({
    name: `权威期刊-${marker}`,
    subject: "哲学",
    databaseType: "journal",
    status: "published"
  });
  databaseId = Number(database.insertId);
  const caller = appRouter.createCaller({
    user: { id: userId, name: `期刊评价用户-${marker}`, role: "user" },
    authMethod: "local" as const,
    requestId: `${marker}-user`,
    clientAddressHash: "journal-review-target-test"
  });

  await assert.rejects(
    caller.journalReviews.submit({
      databaseId,
      journalName: `另一本文库-${marker}`,
      reviewCycle: "约 3 个月",
      acceptanceExperience: `错配名称不应写入评价记录-${marker}`,
      pitfalls: "提交前核对期刊名称。",
      rating: 3
    }),
    (error: unknown) => (error as { code?: string }).code === "BAD_REQUEST"
  );
  assert.equal((await db.select().from(schema.journalReviews).where(drizzle.eq(schema.journalReviews.userId, userId))).length, 0);

  await db.update(schema.subjectDatabases).set({ status: "archived" }).where(drizzle.eq(schema.subjectDatabases.id, databaseId));
  await assert.rejects(
    caller.journalReviews.submit({
      databaseId,
      journalName: `权威期刊-${marker}`,
      reviewCycle: "约 3 个月",
      acceptanceExperience: `已下架期刊不应接受评价-${marker}`,
      pitfalls: "提交前核对公开状态。",
      rating: 3
    }),
    (error: unknown) => (error as { code?: string }).code === "NOT_FOUND"
  );

  await db.update(schema.subjectDatabases).set({ status: "published" }).where(drizzle.eq(schema.subjectDatabases.id, databaseId));
  const submitted = await caller.journalReviews.submit({
    databaseId,
    journalName: `权威期刊-${marker}`,
    reviewCycle: "约 3 个月",
    acceptanceExperience: `名称与 ID 一致时应正常进入审核队列-${marker}`,
    pitfalls: "提交前核对格式和研究范围。",
    rating: 5
  });
  reviewIds.push(submitted.id);
  const mine = (await caller.journalReviews.listMine()).items.find((item) => Number(item.id) === submitted.id);
  assert.equal(mine?.journalName, `权威期刊-${marker}`);
  assert.equal(mine?.databaseId, databaseId);
});
