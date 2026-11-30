import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("网课视频只发布经过审核的官方或学校授权入口并保留课程结构", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `e2e-网课视频-${Date.now()}`;
  const admin = appRouter.createCaller({
    user: { id: 982_001, name: "课程测试管理员", role: "admin" }, authMethod: "local",
    requestId: marker, clientAddressHash: "video-admin"
  });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "video-public" });
  t.after(async () => {
    await db.delete(schema.resources).where(drizzle.eq(schema.resources.title, marker));
    await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });

  const input = {
    title: marker, subject: "教育学", resourceType: "video" as const,
    author: "高校图书馆信息素养课程组", description: "自制测试课程说明，仅链接到经过核验的课程平台。",
    sourceName: "高校在线课程测试平台", url: "https://course.example.edu/courses/information-literacy",
    courseDurationMinutes: 540, courseLanguage: "中文", courseLevel: "本科进阶",
    courseSyllabus: "模块一 学术信息发现\n模块二 文献评价\n模块三 引用规范",
    courseAccessMode: "official_external" as const, rightsStatus: "official_link_only" as const,
    tags: ["信息素养", "在线课程"]
  };

  await assert.rejects(admin.resources.create({ ...input, url: "http://course.example.edu/insecure" }), /HTTPS/);
  await assert.rejects(admin.resources.create({ ...input, rightsStatus: "unknown" }), /必须先核验/);
  assert.equal(Number((await db.select({ value: drizzle.count() }).from(schema.resources)
    .where(drizzle.eq(schema.resources.title, marker)))[0]?.value ?? 0), 0);

  const created = await admin.resources.create(input) as { id: number };
  const [pending] = await db.select().from(schema.resources).where(drizzle.eq(schema.resources.id, created.id)).limit(1);
  assert.equal(pending?.status, "pending");
  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);

  await admin.resources.approve({ id: created.id, expectedStatus: "pending" });
  const detail = await publicCaller.resources.byId({ id: created.id });
  assert.equal(detail.courseDurationMinutes, 540);
  assert.equal(detail.courseLanguage, "中文");
  assert.equal(detail.courseLevel, "本科进阶");
  assert.equal(detail.courseSyllabus, input.courseSyllabus);
  assert.equal(detail.courseAccessMode, "official_external");
  assert.equal(detail.url, input.url);
  assert.ok(detail.verifiedAt instanceof Date);

  await assert.rejects(admin.resources.update({ id: created.id, courseSyllabus: "" }), /课程大纲不能为空/);
  assert.equal((await publicCaller.resources.byId({ id: created.id })).courseSyllabus, input.courseSyllabus);
});
