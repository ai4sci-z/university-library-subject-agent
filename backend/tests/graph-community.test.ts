import assert from "node:assert/strict";
import { test } from "node:test";
import { detectGraphCommunities, discoverAndPersistCommunities, summarizeGraphCommunities } from "../src/lib/graph-community.ts";

const nodes = [
  { id: 1, label: "量子计算", nodeType: "area", subject: "计算机科学", weightedDegree: 21 },
  { id: 2, label: "量子算法", nodeType: "resource", subject: "计算机科学", weightedDegree: 20 },
  { id: 3, label: "量子专家", nodeType: "expert", subject: "计算机科学", weightedDegree: 19 },
  { id: 10, label: "古籍整理", nodeType: "area", subject: "历史学", weightedDegree: 18 },
  { id: 11, label: "敦煌文献", nodeType: "resource", subject: "历史学", weightedDegree: 17 },
  { id: 12, label: "历史专家", nodeType: "expert", subject: "历史学", weightedDegree: 16 },
  { id: 99, label: "孤立主题", nodeType: "subject", subject: "哲学", weightedDegree: 0 }
];

const edges = [
  { srcId: 1, dstId: 2, weight: 10 }, { srcId: 2, dstId: 3, weight: 10 }, { srcId: 1, dstId: 3, weight: 10 },
  { srcId: 10, dstId: 11, weight: 10 }, { srcId: 11, dstId: 12, weight: 10 }, { srcId: 10, dstId: 12, weight: 10 },
  { srcId: 3, dstId: 10, weight: 1 }
];

test("确定性模块度社区发现分开弱连接团簇并保留孤立节点", () => {
  const result = detectGraphCommunities(nodes.map(({ id }) => id), edges);
  assert.equal(result.get(1), result.get(2));
  assert.equal(result.get(2), result.get(3));
  assert.equal(result.get(10), result.get(11));
  assert.equal(result.get(11), result.get(12));
  assert.notEqual(result.get(3), result.get(10));
  assert.ok(result.has(99));
});

test("节点与边输入乱序不影响社区编号", () => {
  const forward = detectGraphCommunities(nodes.map(({ id }) => id), edges);
  const reversed = detectGraphCommunities(nodes.map(({ id }) => id).reverse(), [...edges].reverse());
  assert.deepEqual([...forward.entries()], [...reversed.entries()]);
});

test("社区摘要优先使用主学科与高权重代表节点且长度受控", () => {
  const membership = detectGraphCommunities(nodes.map(({ id }) => id), edges);
  const summaries = summarizeGraphCommunities(nodes, membership);
  const quantum = summaries.find((item) => item.nodeIds.includes(1));
  assert.ok(quantum);
  assert.match(quantum.label, /计算机科学/);
  assert.match(quantum.summary, /量子计算/);
  assert.equal(quantum.size, 3);
  assert.ok(quantum.summary.length <= 500);
});

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
test("社区结果按图版本持久化并可通过查询服务读取", { skip: process.env.DATABASE_URL !== TEST_DATABASE_URL }, async (t) => {
  const [{ db, pool }, schema, drizzle, queries, builds] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/graph-query.ts"), import("../src/lib/graph-build.ts")
  ]);
  const { eq, inArray } = drizzle;
  const version = 800_000 + Math.floor(Date.now() / 1000) % 100_000;
  const resourceIds = [version * 10 + 1, version * 10 + 2];
  t.after(async () => {
    await db.delete(schema.graphCommunities).where(eq(schema.graphCommunities.graphVersion, version));
    await db.delete(schema.graphEdges).where(eq(schema.graphEdges.graphVersion, version));
    await db.delete(schema.graphNodes).where(eq(schema.graphNodes.graphVersion, version));
    await db.delete(schema.graphBuilds).where(eq(schema.graphBuilds.version, version));
    await db.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));
    builds.invalidateGraphVersionCache();
    await pool.end();
  });

  await db.update(schema.graphBuilds).set({ status: "retired" }).where(eq(schema.graphBuilds.status, "active"));
  await db.insert(schema.graphBuilds).values({ version, status: "active", nodeCount: 4, edgeCount: 4, finishedAt: new Date() });
  await db.insert(schema.resources).values([
    { id: resourceIds[0], title: "机器学习", resourceType: "paper", subject: "计算机科学", tags: ["qa-a"], status: "published" },
    { id: resourceIds[1], title: "敦煌", resourceType: "paper", subject: "历史学", tags: ["qa-c"], status: "published" }
  ]);
  await db.insert(schema.graphNodes).values([
    { nodeType: "area", entityId: "qa-a", label: "人工智能", normalizedLabel: "人工智能", subject: "计算机科学", weightedDegree: 11, graphVersion: version },
    { nodeType: "resource", entityId: String(resourceIds[0]), label: "机器学习", normalizedLabel: "机器学习", subject: "计算机科学", weightedDegree: 10, graphVersion: version },
    { nodeType: "area", entityId: "qa-c", label: "古籍", normalizedLabel: "古籍", subject: "历史学", weightedDegree: 9, graphVersion: version },
    { nodeType: "resource", entityId: String(resourceIds[1]), label: "敦煌", normalizedLabel: "敦煌", subject: "历史学", weightedDegree: 8, graphVersion: version }
  ]);
  const inserted = await db.select({ id: schema.graphNodes.id, entityId: schema.graphNodes.entityId })
    .from(schema.graphNodes).where(eq(schema.graphNodes.graphVersion, version));
  const ids = new Map(inserted.map((row) => [row.entityId, row.id]));
  await db.insert(schema.graphEdges).values([
    { srcId: ids.get("qa-a")!, dstId: ids.get(String(resourceIds[0]))!, edgeType: "tagged", weight: 10, directed: 0,
      evidenceType: "db_field", evidenceId: `resources.${resourceIds[0]}.tags`, graphVersion: version },
    { srcId: ids.get(String(resourceIds[0]))!, dstId: ids.get("qa-a")!, edgeType: "tagged", weight: 10, directed: 1,
      evidenceType: "db_field", evidenceId: `resources.${resourceIds[0]}.tags`, graphVersion: version },
    { srcId: ids.get("qa-c")!, dstId: ids.get(String(resourceIds[1]))!, edgeType: "tagged", weight: 10, directed: 0,
      evidenceType: "db_field", evidenceId: `resources.${resourceIds[1]}.tags`, graphVersion: version },
    { srcId: ids.get(String(resourceIds[1]))!, dstId: ids.get("qa-c")!, edgeType: "tagged", weight: 10, directed: 1,
      evidenceType: "db_field", evidenceId: `resources.${resourceIds[1]}.tags`, graphVersion: version }
  ]);

  const persisted = await discoverAndPersistCommunities(version);
  assert.equal(persisted.length, 2);
  const assigned = await db.select({ communityId: schema.graphNodes.communityId }).from(schema.graphNodes)
    .where(inArray(schema.graphNodes.id, [...ids.values()]));
  assert.ok(assigned.every((row) => row.communityId !== null));

  builds.invalidateGraphVersionCache();
  const listing = await queries.listCommunities({ minSize: 1, limit: 10 });
  assert.equal(listing.version, version);
  assert.equal(listing.items.length, 2);
  const detail = await queries.communityDetail({ communityId: listing.items[0]!.communityId, nodeLimit: 10 });
  assert.equal(detail?.nodes.length, 2);
  assert.ok(detail?.nodes.every((node) => node.communityId === detail.communityId));
});
