import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("专家公开档案来源、入驻状态和管理员闭环真实落库且不允许资料 API 绑定身份", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "专家档案测试只能运行在隔离测试库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = `expert-profile-${Date.now()}`;
  const ids: number[] = [];
  t.after(async () => {
    if (ids.length) await db.delete(schema.experts).where(drizzle.inArray(schema.experts.id, ids));
    await pool.end();
  });

  const admin = appRouter.createCaller({
    user: { id: 1, name: "专家档案管理员", role: "admin" },
    authMethod: "local",
    requestId: marker,
    clientAddressHash: "expert-profile-test"
  });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null });

  await assert.rejects(admin.experts.create({
    name: `${marker}-不安全链接`, title: "研究员", institution: "测试大学", subject: "交叉学科",
    institutionHomepageUrl: "http://example.edu/profile"
  }), /必须使用 HTTPS/);
  const [invalidRows] = await db.select({ value: drizzle.count() }).from(schema.experts)
    .where(drizzle.like(schema.experts.name, `${marker}-%`));
  assert.equal(Number(invalidRows?.value ?? 0), 0, "非法链接不得产生数据库副作用");

  const created = await admin.experts.create({
    name: `${marker}-公开学者`, title: "研究员", institution: "测试大学", subject: "交叉学科",
    bio: "用于验收的自制公开专家档案，不指向真实个人。", researchAreas: ["知识组织", "数字人文"],
    institutionHomepageUrl: "https://institution.example.edu",
    academicHomepageUrl: "https://institution.example.edu/people/test-scholar",
    profileSourceName: "测试大学公开教师目录",
    profileSourceUrl: "https://institution.example.edu/directory/test-scholar",
    rightsNote: "仅展示自制测试元数据，以来源页面为准。",
    metadataVerifiedAt: new Date("2026-08-12T08:00:00Z"),
    verified: true,
    ...({ userId: 991_337 } as Record<string, unknown>)
  } as Parameters<typeof admin.experts.create>[0]);
  ids.push(created.id);

  const detail = await publicCaller.experts.byId({ id: created.id });
  assert.equal(detail.residencyStatus, "public_unclaimed", "资料已核验不能冒充真实账号入驻");
  assert.equal(detail.consultationAvailable, false);
  assert.equal(detail.profileSourceName, "测试大学公开教师目录");
  assert.equal(detail.institutionHomepageUrl, "https://institution.example.edu");
  for (const privateField of ["userId", "email", "phone", "office", "verified"] as const) {
    assert.equal(Object.hasOwn(detail, privateField), false, `公开详情不得返回 ${privateField}`);
  }
  const [stored] = await db.select({ userId: schema.experts.userId }).from(schema.experts)
    .where(drizzle.eq(schema.experts.id, created.id)).limit(1);
  assert.equal(stored?.userId, null, "管理员资料 API 的额外 userId 必须被输入白名单丢弃");

  const adminPage = await admin.experts.adminList({ keyword: marker, page: 1, pageSize: 10 });
  assert.equal(adminPage.items.find((item) => item.id === created.id)?.profileSourceUrl,
    "https://institution.example.edu/directory/test-scholar");
  await admin.experts.update({
    id: created.id,
    profileSourceName: "测试大学学者主页",
    profileSourceUrl: "https://institution.example.edu/scholars/test-scholar",
    metadataVerifiedAt: new Date("2026-08-13T08:00:00Z")
  });
  assert.equal((await publicCaller.experts.byId({ id: created.id })).profileSourceName, "测试大学学者主页");

  assert.equal((await admin.experts.remove({ id: created.id })).ok, true);
  await assert.rejects(publicCaller.experts.byId({ id: created.id }), /专家不存在/);
  const archived = await admin.experts.adminList({ keyword: marker, page: 1, pageSize: 10 });
  assert.equal(archived.items.find((item) => item.id === created.id)?.isActive, false,
    "归档记录必须留在管理端以便审计而不是物理删除");

  await admin.experts.update({ id: created.id, isActive: true });
  assert.equal((await publicCaller.experts.byId({ id: created.id })).name, `${marker}-公开学者`,
    "恢复展示后公开详情必须重新可见");

  // 最终仍归档测试档案，避免隔离环境复用时污染公开列表。
  await admin.experts.remove({ id: created.id });
});
