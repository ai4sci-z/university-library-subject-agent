import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("SW14 标注按用户隔离，拒绝未发布资源并支持分页统计", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `sw14-${randomUUID()}`;
  let publishedId = 0;
  let draftId = 0;
  let annotationId = 0;
  const user = appRouter.createCaller({ user: { id: 1, name: "user-a", role: "user" }, authMethod: "local", requestId: marker });
  const otherUser = appRouter.createCaller({ user: { id: 2, name: "user-b", role: "user" }, authMethod: "local", requestId: `${marker}-b` });
  const anonymous = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-anonymous` });

  t.after(async () => {
    if (annotationId) await db.delete(schema.userResourceAnnotations).where(orm.eq(schema.userResourceAnnotations.id, annotationId));
    await db.delete(schema.userResourceAnnotations).where(orm.like(schema.userResourceAnnotations.content, `${marker}%`));
    if (publishedId) await db.delete(schema.resources).where(orm.eq(schema.resources.id, publishedId));
    if (draftId) await db.delete(schema.resources).where(orm.eq(schema.resources.id, draftId));
    await pool.end();
  });

  const [published] = await db.insert(schema.resources).values({
    title: `${marker} published`, subject: "工学", resourceType: "paper", status: "published",
    description: "SW14 isolation fixture", url: "https://example.edu/sw14", rightsStatus: "official_link_only"
  });
  publishedId = Number(published.insertId);
  const [draft] = await db.insert(schema.resources).values({
    title: `${marker} draft`, subject: "工学", resourceType: "paper", status: "draft",
    description: "SW14 unpublished fixture", url: "https://example.edu/sw14-draft", rightsStatus: "official_link_only"
  });
  draftId = Number(draft.insertId);

  await assert.rejects(anonymous.annotations.listMine({ resourceId: publishedId }), /需要登录/);
  await assert.rejects(user.annotations.create({ resourceId: publishedId, content: "正文中的关键方法", unexpected: true } as never), /无效|Unrecognized|unrecognized/i);
  await assert.rejects(user.annotations.create({ resourceId: draftId, content: "不应写入" }), /不存在或尚未公开/);

  const created = await user.annotations.create({ resourceId: publishedId, content: `${marker} 正文中的关键方法` });
  annotationId = created.id;
  await user.annotations.update({ id: annotationId, content: `${marker} 已补充页码的关键方法` });
  assert.equal((await user.annotations.listMine({ resourceId: publishedId })).items[0]?.content, `${marker} 已补充页码的关键方法`);
  assert.equal((await otherUser.annotations.listMine({ resourceId: publishedId })).items.length, 0);
  await assert.rejects(otherUser.annotations.update({ id: annotationId, content: "越权更新" }), /标注不存在/);
  await assert.rejects(otherUser.annotations.remove({ id: annotationId }), /标注不存在/);

  await user.annotations.create({ resourceId: publishedId, content: `${marker} 补充一个引用` });
  const page = await user.annotations.listAllMine({ page: 1, pageSize: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  assert.equal((await user.annotations.listMine({ resourceId: publishedId })).items[0]?.content, `${marker} 补充一个引用`);

  const statsBefore = await otherUser.stats.overview();
  const otherCreated = await otherUser.annotations.create({ resourceId: publishedId, content: `${marker} 用户 B 的私有标注` });
  const statsAfter = await otherUser.stats.overview();
  assert.equal(statsAfter.annotations, statsBefore.annotations + 1);
  await otherUser.annotations.remove({ id: otherCreated.id });
});
