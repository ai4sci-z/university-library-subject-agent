import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("资源审核状态机、公开边界和管理端全状态读取形成闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "资源审核测试只能运行在隔离测试库");
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.js"),
    import("../src/db/client.js"),
    import("../src/db/schema.js"),
    import("drizzle-orm")
  ]);
  const marker = `resource-review-${randomUUID()}`;
  const admin = appRouter.createCaller({
    user: { id: 998101, name: "资源审核管理员", role: "admin" },
    authMethod: "local",
    requestId: marker,
    clientAddressHash: "resource-review-admin"
  });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  const userCaller = appRouter.createCaller({
    user: { id: 998103, name: "普通资源用户", role: "user" },
    authMethod: "local",
    requestId: `${marker}-user`
  });
  const resourceIds: number[] = [];

  t.after(async () => {
    if (resourceIds.length) {
      await db.delete(schema.resources).where(orm.inArray(schema.resources.id, resourceIds));
    }
    await db.delete(schema.notifications).where(orm.eq(schema.notifications.userId, 998102));
    await db.delete(schema.userPublications).where(orm.eq(schema.userPublications.title, marker));
    await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });

  const created = await admin.resources.create({
    title: marker,
    subject: "工学",
    resourceType: "paper",
    author: "资源审核测试作者",
    description: "用于资源审核状态机和公开可见性回归的自制测试资源。",
    sourceName: "资源审核测试来源",
    url: "https://resource-review.example.edu/item",
    publicationYear: 2026,
    rightsStatus: "official_link_only"
  });
  resourceIds.push(created.id);
  await assert.rejects(userCaller.resources.adminList({ page: 1, pageSize: 20 }), /需要管理员权限/);
  await assert.rejects(userCaller.resources.approve({ id: created.id, expectedStatus: "pending" }), /需要管理员权限/);
  await assert.rejects(userCaller.resources.reject({ id: created.id, expectedStatus: "pending" }), /需要管理员权限/);
  await db.insert(schema.userPublications).values({
    userId: 998102,
    title: marker,
    publicationType: "论文",
    subject: "工学",
    authors: "资源审核测试作者",
    journal: "资源审核测试来源",
    publicationYear: 2026,
    url: "https://resource-review.example.edu/item",
    description: "用于验证资源审核通知的关联提交记录。",
    publishedResourceId: created.id,
    status: "pending"
  });

  const draft = await db.insert(schema.resources).values({
    title: `${marker}-draft`, subject: "工学", resourceType: "paper", status: "draft"
  });
  const archived = await db.insert(schema.resources).values({
    title: `${marker}-archived`, subject: "工学", resourceType: "paper", status: "archived"
  });
  resourceIds.push(Number(draft[0].insertId), Number(archived[0].insertId));

  const allStatuses = await admin.resources.adminList({ keyword: marker, page: 1, pageSize: 20 });
  assert.deepEqual(
    new Set(allStatuses.items.map((item) => item.status)),
    new Set(["pending", "draft", "archived"]),
    "管理员列表必须能看到未发布的全部资源状态"
  );
  for (const status of ["pending", "draft", "archived"] as const) {
    const filtered = await admin.resources.adminList({ keyword: marker, status, page: 1, pageSize: 20 });
    assert.ok(filtered.items.every((item) => item.status === status));
  }
  await assert.rejects(admin.resources.approve({ id: Number(archived[0].insertId), expectedStatus: "archived" }), /已归档资源不能直接审核/);
  await assert.rejects(admin.resources.reject({ id: Number(archived[0].insertId), expectedStatus: "archived" }), /已归档资源不能直接审核/);
  await assert.rejects(admin.resources.approve({ id: created.id } as never), /expectedStatus/);

  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);
  assert.equal((await publicCaller.resources.list({ keyword: marker, page: 1, pageSize: 20 })).total, 0);
  assert.equal((await publicCaller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 20 })).total, 0);

  const approved = await admin.resources.approve({ id: created.id, expectedStatus: "pending" });
  assert.equal(approved.changed, true);
  assert.equal(approved.status, "published");
  assert.equal((await db.select({ id: schema.notifications.id }).from(schema.notifications)
    .where(orm.eq(schema.notifications.userId, 998102))).length, 1, "关联提交者应收到一次通过通知");
  const repeatedApprove = await admin.resources.approve({ id: created.id, expectedStatus: "pending" });
  assert.equal(repeatedApprove.changed, false, "重复通过必须幂等返回且不能重复写副作用");
  assert.equal((await db.select({ id: schema.notifications.id }).from(schema.notifications)
    .where(orm.eq(schema.notifications.userId, 998102))).length, 1, "幂等重试不得重复通知");
  assert.equal((await publicCaller.resources.byId({ id: created.id })).title, marker);
  assert.equal((await publicCaller.resources.list({ keyword: marker, page: 1, pageSize: 20 })).total, 1);
  assert.equal((await publicCaller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 20 })).total, 1);
  assert.equal((await admin.resources.adminList({ keyword: marker, status: "published", page: 1, pageSize: 20 })).items.find((item) => item.id === created.id)?.status, "published");

  await assert.rejects(
    admin.resources.reject({ id: created.id, expectedStatus: "pending" }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT"
  );
  const rejected = await admin.resources.reject({ id: created.id, expectedStatus: "published" });
  assert.equal(rejected.changed, true);
  assert.equal(rejected.status, "rejected");
  assert.equal((await db.select({ id: schema.notifications.id }).from(schema.notifications)
    .where(orm.eq(schema.notifications.userId, 998102))).length, 2, "下架也应通知关联提交者");
  const repeatedReject = await admin.resources.reject({ id: created.id, expectedStatus: "published" });
  assert.equal(repeatedReject.changed, false);
  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);
  assert.equal((await publicCaller.resources.list({ keyword: marker, page: 1, pageSize: 20 })).total, 0);
  assert.equal((await admin.resources.adminList({ keyword: marker, status: "rejected", page: 1, pageSize: 20 })).items.find((item) => item.id === created.id)?.status, "rejected");

  const auditRows = await db.select({ action: schema.auditLogs.action })
    .from(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
  assert.equal(auditRows.filter((row) => row.action === "resource.approve").length, 1);
  assert.equal(auditRows.filter((row) => row.action === "resource.reject").length, 1);

  const concurrent = await admin.resources.create({
    title: `${marker}-concurrent`, subject: "工学", resourceType: "paper",
    description: "用于并发审核保护的自制测试资源。", rightsStatus: "unknown"
  });
  resourceIds.push(concurrent.id);
  const outcomes = await Promise.allSettled([
    admin.resources.approve({ id: concurrent.id, expectedStatus: "pending" }),
    admin.resources.reject({ id: concurrent.id, expectedStatus: "pending" })
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
  const rejectedOutcome = outcomes.find((outcome) => outcome.status === "rejected");
  assert.equal((rejectedOutcome as PromiseRejectedResult).reason.code, "CONFLICT");
});
