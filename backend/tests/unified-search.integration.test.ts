import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("统一检索合并已发布资源与期刊导航，并保持来源、时间和分页口径", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `unified-search-${randomUUID()}`;
  let resourceId = 0;
  let journalId = 0;
  let expertId = 0;
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  t.after(async () => {
    if (resourceId) await db.delete(schema.resources).where(orm.eq(schema.resources.id, resourceId));
    if (journalId) await db.delete(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, journalId));
    if (expertId) await db.delete(schema.experts).where(orm.eq(schema.experts.id, expertId));
    await pool.end();
  });

  const [resourceResult] = await db.insert(schema.resources).values({
    title: `${marker} 资源`, subject: "工学", resourceType: "paper", author: "统一检索测试作者",
    sourceName: "测试学术库", description: "跨源统一检索夹具", url: "https://example.edu/resource",
    publicationYear: 2026, rightsStatus: "official_link_only", status: "published"
  });
  resourceId = Number(resourceResult.insertId);
  const [journalResult] = await db.insert(schema.subjectDatabases).values({
    name: `${marker} 期刊`, englishName: "Unified Search Journal", subject: "工学", databaseType: "journal",
    publisher: "测试出版机构", description: "跨源统一检索期刊夹具", url: "https://example.edu/journal",
    latestIssuePublishedAt: new Date("2026-06-01T00:00:00.000Z"), status: "published", accessType: "public"
  });
  journalId = Number(journalResult.insertId);

  const [expertResult] = await db.insert(schema.experts).values({
    name: `${marker} 专家`, title: "教授", institution: "测试大学", subject: "工学",
    bio: "跨源统一检索专家夹具", researchAreas: ["统一检索", "学术资源"],
    academicHomepageUrl: "https://example.edu/expert", profileSourceName: "测试大学公开档案",
    profileSourceUrl: "https://example.edu/expert-profile", rightsNote: "仅展示公开档案",
    influenceScore: 88, verified: true, isActive: true
  });
  expertId = Number(expertResult.insertId);

  const result = await publicCaller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 1 });
  assert.equal(result.total, 3);
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.sources, { resources: 1, catalogs: 1, experts: 1 });
  assert.equal(result.truncated, false);
  assert.ok(["resource", "catalog", "expert"].includes(result.items[0]?.sourceKind ?? ""));

  const catalogOnly = await publicCaller.resources.unifiedSearch({ keyword: marker, type: "journal", page: 1, pageSize: 20 });
  assert.equal(catalogOnly.total, 1);
  assert.equal(catalogOnly.items[0]?.sourceKind, "catalog");
  assert.equal(catalogOnly.items[0]?.detailPath, `/journals/db-journal-${journalId}`);

  const expertOnly = await publicCaller.resources.unifiedSearch({ keyword: marker, type: "expert", page: 1, pageSize: 20 });
  assert.equal(expertOnly.total, 1);
  assert.equal(expertOnly.items[0]?.sourceKind, "expert");
  assert.equal(expertOnly.items[0]?.detailPath, `/experts/db-expert-${expertId}`);
  assert.equal(expertOnly.items[0]?.sourceName, "测试大学");
  assert.equal("email" in (expertOnly.items[0] ?? {}), false);
  assert.equal("phone" in (expertOnly.items[0] ?? {}), false);

  const yearFiltered = await publicCaller.resources.unifiedSearch({ keyword: marker, fromYear: 2026, toYear: 2026, page: 1, pageSize: 20 });
  assert.equal(yearFiltered.total, 2, "无公开年份的专家不得伪造为年份命中");
  assert.equal(yearFiltered.items.some((item) => item.sourceKind === "expert"), false);

  const yearExcluded = await publicCaller.resources.unifiedSearch({ keyword: marker, fromYear: 2027, page: 1, pageSize: 20 });
  assert.equal(yearExcluded.total, 0);
  await assert.rejects(
    publicCaller.resources.unifiedSearch({ keyword: marker, fromYear: 2027, toYear: 2026, page: 1, pageSize: 20 }),
    /结束年份不能早于开始年份/
  );
});
