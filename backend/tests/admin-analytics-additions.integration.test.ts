import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const testDatabase = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";

test("区间新增用户和资源与业务记录按北京时间边界对账", { skip: process.env.DATABASE_URL !== testDatabase }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, { eq, inArray }] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `stats-${randomUUID().slice(0, 12)}`;
  const caller = appRouter.createCaller({ user: { id: 990_001, name: marker, role: "admin" }, authMethod: "local", requestId: marker });
  const window = { from: "2032-02-29", to: "2032-03-01", metric: "usage" as const };
  const before = await caller.analytics.trends(window);
  const userIds: number[] = [];
  const resourceIds: number[] = [];
  t.after(async () => {
    if (resourceIds.length) await db.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));
    if (userIds.length) {
      await db.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, userIds));
      await db.delete(schema.localUsers).where(inArray(schema.localUsers.userId, userIds));
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    }
    await pool.end();
  });
  const timestamps = [
    "2032-02-28T15:59:59Z", // Just before Shanghai start.
    "2032-02-28T16:00:00Z", "2032-02-29T16:00:00Z", "2032-03-01T15:59:59Z",
    "2032-03-01T16:00:00Z" // Exclusive upper boundary.
  ];
  const statuses = ["published", "draft", "pending", "archived", "rejected"] as const;
  for (const [index, timestamp] of timestamps.entries()) {
    const createdAt = new Date(timestamp);
    const email = `${marker}-${index}@example.invalid`;
    const [user] = await db.insert(schema.users).values({ name: marker, email, createdAt });
    const userId = Number(user.insertId);
    userIds.push(userId);
    await db.insert(schema.localUsers).values({
      userId, username: `${marker}-${index}`, displayName: marker, email, createdAt,
      passwordHash: "disabled-test-account-without-valid-hash", status: "disabled"
    });
    const [resource] = await db.insert(schema.resources).values({
      title: `${marker}-${index}`, subject: "计算机科学", resourceType: "paper", status: statuses[index], createdAt
    });
    resourceIds.push(Number(resource.insertId));
  }
  // An OAuth-only identity is not a local registration and must not be double-counted.
  const [oauthUser] = await db.insert(schema.users).values({
    name: marker, email: `${marker}-oauth@example.invalid`, createdAt: new Date(timestamps[1]!)
  });
  userIds.push(Number(oauthUser.insertId));

  await t.test("下界包含、上界排除，全部审核状态计入且两个指标独立", async () => {
    const after = await caller.analytics.trends(window);
    assert.deepEqual(after.window, { from: window.from, to: window.to, days: 2, timezone: "Asia/Shanghai" });
    assert.deepEqual(after.additions, { registeredUsers: before.additions.registeredUsers + 3, resources: before.additions.resources + 3 });
    assert.deepEqual(after.days, before.days, "用户和资源新增不应虚增访问或任务量");
    const tasks = await caller.analytics.trends({ ...window, metric: "tasks" });
    assert.deepEqual(tasks.additions, after.additions, "切换图表指标不改变同一区间的新增统计");
    await db.update(schema.resources).set({ publicationYear: 1990, status: "published" }).where(eq(schema.resources.id, resourceIds[1]!));
    assert.deepEqual((await caller.analytics.trends(window)).additions, after.additions, "资源入库时间不应被出版年份或审核变化替代");
    await db.delete(schema.resources).where(eq(schema.resources.id, resourceIds[2]!));
    assert.equal((await caller.analytics.trends(window)).additions.resources, after.additions.resources - 1, "物理删除后按现存业务记录重算，不冒充历史存量快照");
  });
  await t.test("空区间明确返回零值", async () => {
    const empty = await caller.analytics.trends({ from: "2033-02-01", to: "2033-02-01" });
    assert.deepEqual(empty.additions, { registeredUsers: 0, resources: 0 });
  });
  await t.test("浏览记录覆盖各模块，跨日重访更新原记录而不冒充历史访问次数", async () => {
    const { shanghaiDateKey, shanghaiDayStart } = await import("../src/api/analytics.ts");
    const now = new Date();
    const yesterday = shanghaiDayStart(1, now);
    const yesterdayKey = shanghaiDateKey(yesterday);
    const todayKey = shanghaiDateKey(now);
    const yesterdayWindow = { from: yesterdayKey, to: yesterdayKey };
    const todayWindow = { from: todayKey, to: todayKey };
    const visits = (result: Awaited<ReturnType<typeof caller.analytics.trends>>) => result.days.reduce((sum, day) => sum + day.visits, 0);
    const beforeYesterday = visits(await caller.analytics.trends(yesterdayWindow));
    const beforeToday = visits(await caller.analytics.trends(todayWindow));
    const actorId = userIds[0]!;
    for (const module of ["学科资源", "专家学者", "学术活动"] as const) {
      await db.insert(schema.browseRecords).values({ userId: actorId, module, itemId: marker,
        title: marker, subject: "计算机科学", createdAt: yesterday });
    }
    assert.equal(visits(await caller.analytics.trends(yesterdayWindow)), beforeYesterday + 3);
    const rowsBefore = await db.select().from(schema.browseRecords).where(eq(schema.browseRecords.userId, actorId));
    const actor = appRouter.createCaller({ user: { id: actorId, name: marker, role: "user" }, authMethod: "local", requestId: marker });
    await actor.browse.record({ module: "学科资源", itemId: marker, title: marker, subject: "计算机科学" });
    const rowsAfter = await db.select().from(schema.browseRecords).where(eq(schema.browseRecords.userId, actorId));
    assert.deepEqual(rowsAfter.map((row) => row.id).sort(), rowsBefore.map((row) => row.id).sort());
    assert.equal(visits(await caller.analytics.trends(yesterdayWindow)), beforeYesterday + 2);
    const today = await caller.analytics.trends(todayWindow);
    assert.equal(visits(today), beforeToday + 1);
    assert.equal(today.bySource.find((row) => row.source === "browse_records")?.label, "浏览记录");
  });
  await t.test("匿名、普通用户和专家不能查看统计，非法日期返回BAD_REQUEST", async () => {
    for (const role of [undefined, "user", "expert"] as const) {
      const denied = appRouter.createCaller({ user: role ? { id: 990_002, name: marker, role } : null });
      await assert.rejects(denied.analytics.trends(window), { code: role ? "FORBIDDEN" : "UNAUTHORIZED" });
    }
    for (const range of [
      { from: "2032-03-01", to: "2032-02-29" },
      { from: "2031-02-29", to: "2031-03-01" },
      { from: "2031-01-01", to: "2032-01-02" }
    ]) await assert.rejects(caller.analytics.trends(range), { code: "BAD_REQUEST" });
  });
});
