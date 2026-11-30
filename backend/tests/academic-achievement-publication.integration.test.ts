import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("审核学术成果会幂等地产生唯一公开资源，并可撤回后原位恢复", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "学术成果集成测试只能运行在 subject_agent_test");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = `e2e-公开学术成果-${Date.now()}`;
  const doi = `10.5555/library.${Date.now()}`;
  const officialUrl = `https://repository.example.edu/works/${encodeURIComponent(marker)}`;
  const userId = 980_001;
  const userCaller = appRouter.createCaller({
    user: { id: userId, name: "成果测试用户", role: "user" }, authMethod: "local", requestId: marker, clientAddressHash: "academic-user"
  });
  const adminCaller = appRouter.createCaller({
    user: { id: 980_002, name: "成果测试管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "academic-admin"
  });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "academic-public" });

  t.after(async () => {
    const publications = await db.select().from(schema.userPublications).where(drizzle.eq(schema.userPublications.title, marker));
    const resourceIds = publications
      .map((row) => Number((row as unknown as { publishedResourceId?: number | null }).publishedResourceId))
      .filter(Number.isInteger);
    if (resourceIds.length) await db.delete(schema.resources).where(drizzle.inArray(schema.resources.id, resourceIds));
    await db.delete(schema.userPublications).where(drizzle.eq(schema.userPublications.title, marker));
    await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });

  const submitted = await (userCaller.publications.submit as (input: Record<string, unknown>) => Promise<{ id: number }>)({
    title: marker,
    publicationType: "论文",
    subject: "哲学",
    authors: "成果测试用户、共同作者",
    journal: "高校学术成果测试辑刊",
    publicationYear: 2026,
    doi,
    url: officialUrl,
    description: "这是用于隔离数据库验收的自制学术成果摘要，不包含任何第三方全文。"
  });

  const adminList = await adminCaller.publications.list({ page: 1, pageSize: 100 });
  const listedSubmission = adminList.items.find((row) => row.id === submitted.id);
  assert.equal(listedSubmission?.submitterName, null, "不存在的隔离夹具账号必须诚实返回空值，不能拿作者署名冒充提交账号");
  assert.equal(listedSubmission?.authors, "成果测试用户、共同作者");

  const first = await adminCaller.publications.approve({ id: submitted.id, expectedStatus: "pending" }) as { resourceId?: number; created?: boolean };
  assert.ok(Number.isInteger(first.resourceId), "审核通过必须返回公开资源落点");
  const second = await adminCaller.publications.approve({ id: submitted.id, expectedStatus: "pending" }) as { resourceId?: number; created?: boolean };
  assert.equal(second.resourceId, first.resourceId, "重复审核不得创建第二条公开资源");
  assert.equal(second.created, false);
  assert.equal(Number((await db.select({ value: drizzle.count() }).from(schema.auditLogs)
    .where(drizzle.and(
      drizzle.eq(schema.auditLogs.requestId, marker),
      drizzle.eq(schema.auditLogs.action, "publication.approve")
    )))[0]?.value ?? 0), 1, "同状态重复审核不得重复写审计");

  const listed = await publicCaller.resources.list({ keyword: marker, type: "paper", page: 1, pageSize: 10 });
  assert.equal(listed.total, 1);
  assert.equal(Number(listed.items[0]?.id), first.resourceId);
  const detail = await publicCaller.resources.byId({ id: first.resourceId! }) as unknown as {
    doi: string | null; url: string | null; sourceName: string | null;
    rightsStatus: string; verifiedAt: Date | null;
  };
  assert.equal(detail.doi, doi);
  assert.equal(detail.url, officialUrl);
  assert.equal(detail.sourceName, "高校学术成果测试辑刊");
  assert.equal(detail.rightsStatus, "official_link_only");
  assert.ok(detail.verifiedAt instanceof Date);

  const rejectionReason = `来源核验材料需要补充-${marker}`;
  await assert.rejects(
    adminCaller.publications.reject({ id: submitted.id, expectedStatus: "pending", adminNotes: rejectionReason }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT",
    "旧页面不能用待审核快照覆盖另一名管理员刚完成的通过结果"
  );
  assert.equal((await publicCaller.resources.list({ keyword: marker, type: "paper", page: 1, pageSize: 10 })).total, 1);
  await adminCaller.publications.reject({ id: submitted.id, expectedStatus: "approved", adminNotes: rejectionReason });
  const mineAfterReject = await userCaller.publications.listMine();
  assert.equal(mineAfterReject.items.find((row) => Number(row.id) === submitted.id)?.adminNotes, rejectionReason,
    "驳回原因必须持久化并可由提交者读取，不能只存在通知正文");
  await assert.rejects(publicCaller.resources.byId({ id: first.resourceId! }), /资源不存在/);
  const hidden = await publicCaller.resources.list({ keyword: marker, type: "paper", page: 1, pageSize: 10 });
  assert.equal(hidden.total, 0, "撤回成果不得继续出现在公开列表");

  await assert.rejects(
    adminCaller.publications.approve({ id: submitted.id, expectedStatus: "approved" }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT",
    "旧页面不能用已通过快照覆盖另一名管理员刚完成的驳回结果"
  );
  const restored = await adminCaller.publications.approve({ id: submitted.id, expectedStatus: "rejected" }) as { resourceId?: number };
  assert.equal(restored.resourceId, first.resourceId, "恢复发布必须复用原公开资源 ID");
  const [publicationAfterRestore] = await db.select({ status: schema.userPublications.status, adminNotes: schema.userPublications.adminNotes })
    .from(schema.userPublications).where(drizzle.eq(schema.userPublications.id, submitted.id)).limit(1);
  assert.equal(publicationAfterRestore?.status, "approved");
  assert.equal(publicationAfterRestore?.adminNotes, null, "重新通过后不得把旧驳回原因伪装成审核说明");
  assert.equal((await publicCaller.resources.list({ keyword: marker, type: "paper", page: 1, pageSize: 10 })).total, 1);

  const removed = await adminCaller.resources.remove({ id: first.resourceId! }) as { archived?: boolean };
  assert.equal(removed.archived, true, "投稿审核生成的公开资源只能归档，不能硬删除后留下断链");
  const [publicationAfterArchive] = await db.select({ status: schema.userPublications.status })
    .from(schema.userPublications).where(drizzle.eq(schema.userPublications.id, submitted.id)).limit(1);
  assert.equal(publicationAfterArchive?.status, "rejected");
  assert.equal((await db.select({ value: drizzle.count() }).from(schema.resources)
    .where(drizzle.eq(schema.resources.id, first.resourceId!)))[0]?.value, 1);
  await adminCaller.publications.approve({ id: submitted.id, expectedStatus: "rejected" });
  assert.equal((await publicCaller.resources.list({ keyword: marker, type: "paper", page: 1, pageSize: 10 })).total, 1);
});
