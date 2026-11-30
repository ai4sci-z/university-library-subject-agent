import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { db, pool } from "../src/db/client.ts";
import { invalidateGraphVersionCache } from "../src/lib/graph-build.ts";
import { communityDetail, edgeEvidence, expandCluster, listCommunities, neighborhood, nodeDetail, shortestPath } from "../src/lib/graph-query.ts";
import { loadPlatformSources } from "../src/lib/graph-sources.ts";
import { retrieveGraphContext } from "../src/lib/graph-rag.ts";

beforeEach((t) => {
  for (const method of ["query", "execute", "getConnection"] as const) {
    t.mock.method(pool, method, () => { throw new Error("Network disabled in graph query contract tests"); });
  }
});

// Scripted Drizzle replies exercise orchestration without a socket or database. SQL predicates are inspected separately.
async function replies(rows: unknown[][], run: (predicates: { sql: string; params: unknown[] }[]) => Promise<void>) {
  const pending = [...rows];
  const predicates: { sql: string; params: unknown[] }[] = [];
  const dialect = new MySqlDialect();
  invalidateGraphVersionCache();
  const stub = mock.method(db, "select", () => {
    assert.ok(pending.length, "unexpected extra read");
    const result = pending.shift();
    const query = {
      from: () => query, innerJoin: () => query, orderBy: () => query, groupBy: () => query, having: () => query, limit: () => query, offset: () => query,
      where: (predicate: Parameters<MySqlDialect["sqlToQuery"]>[0]) => { predicates.push(dialect.sqlToQuery(predicate)); return query; },
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve)
    };
    return query as never;
  });
  const transaction = mock.method(db, "transaction", async (run, config) => {
    assert.deepEqual(config, { isolationLevel: "repeatable read", accessMode: "read only" });
    return run({ select: db.select } as never);
  });
  try { await run(predicates); assert.equal(pending.length, 0, "expected reads not consumed"); }
  finally { transaction.mock.restore(); stub.mock.restore(); invalidateGraphVersionCache(); }
}

const center = { id: 1, graphVersion: 7, nodeType: "subject", entityId: "哲学", label: "哲学", subject: "哲学", degree: 2, weight: 1, year: null, communityId: 1 };
const leaf = { ...center, id: 2, nodeType: "resource", entityId: "4", label: "资料", degree: 1 };
const edge = { srcId: 1, dstId: 2, edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceId: "resources.4.subject", evidenceType: "db_field", evidenceText: null, directed: 0 };

test("a truncated neighborhood retains its derived center and existing topology semantics", async () => {
  await replies([[{ version: 7 }], [center]], async () => {
    const result = await neighborhood({ centerType: "subject", centerId: "哲学", depth: 1, minDegree: 0, maxNodes: 1 });
    assert.deepEqual(result.nodes.map((node) => node.key), ["subject:哲学"]);
    assert.equal(result.stats.returned, 1);
  });
  await replies([[{ version: 7 }], [center], [edge], [leaf], [edge]], async () => {
    const result = await neighborhood({ centerType: "subject", centerId: "哲学", depth: 1, minDegree: 0, maxNodes: 3 });
    assert.deepEqual(result.nodes.map((node) => node.key), ["subject:哲学", "resource:4"]);
    assert.equal(result.edges.length, 1);
    assert.equal(result.nodes[1]!.detailUrl, "/resources/db-resource-4");
  });
});

test("community summaries use current visible representatives and graph traversal retains its contracts", async () => {
  const community = { communityId: 1, label: "既有社区名称", summary: "既有社区摘要", size: 8000, importance: "3.0000", level: 0 };
  const aggregate = { communityId: 1, size: 1, importance: "3.0000", level: 0 };
  await replies([[{ version: 7 }], [aggregate], [center]], async (predicates) => {
    assert.deepEqual((await listCommunities({ minSize: 1, limit: 1 })).items, [{
      communityId: 1, label: "哲学", summary: "包含 1 个当前公开节点，代表节点：哲学。", size: 1, importance: 3, level: 0
    }]);
    assert.ok(predicates.slice(1).every((predicate) =>
      /current_community_edge/.test(predicate.sql) && /current_community_edge\.directed = 1/.test(predicate.sql)),
    "community list and representative reads must reject stale materialized relations");
  });
  await replies([[{ version: 7 }], [aggregate], [center]], async (predicates) => {
    const result = await communityDetail({ communityId: 1, nodeLimit: 1 });
    assert.equal(result?.label, "哲学");
    assert.equal(result?.summary, "包含 1 个当前公开节点，代表节点：哲学。");
    assert.equal(result?.nodes[0]?.key, "subject:哲学");
    assert.ok(predicates.slice(1).every((predicate) =>
      /current_community_edge/.test(predicate.sql) && /current_community_edge\.directed = 1/.test(predicate.sql)),
    "community detail and node reads must reject stale materialized relations");
  });
  await replies([[{ version: 7 }], [center], [{ value: 1 }], [{ ...leaf, edgeType: edge.edgeType, edgeWeight: edge.weight, confidence: edge.confidence }]], async (predicates) => {
    const result = await expandCluster({ graphVersion: 7, parentType: "subject", parentId: "哲学", nodeType: "resource", offset: 0, limit: 1 });
    assert.equal(result.version, 7);
    assert.equal(result.nodes[0]!.key, "resource:4");
    assert.equal(result.remaining, 0);
    assert.equal(result.edges[0]!.source, "subject:哲学");
    assert.equal(result.edges[0]!.target, "resource:4");
    assert.ok(predicates.slice(1).every((predicate) => predicate.params.includes(7)), "all expansion reads bind the snapshot version");
  });
  await replies([[{ version: 7 }], [center], [leaf], [edge], [{ id: leaf.id }], [center, leaf]], async () => {
    const result = await shortestPath({ fromType: "subject", fromId: "哲学", toType: "resource", toId: "4" });
    assert.equal(result.found, true);
    assert.deepEqual(result.nodes.map((node) => node.key), ["subject:哲学", "resource:4"]);
  });
});

test("edge evidence resolves a derived endpoint in either request direction and deduplicates materialized pairs", async () => {
  const live = { id: 4, title: "资料", subject: "哲学", summary: "作者", author: "作者", tags: [] };
  for (const reverse of [false, true]) await replies([[{ version: 7 }], [{ id: reverse ? 2 : 1 }], [{ id: reverse ? 1 : 2 }], [edge, { ...edge, srcId: 2, dstId: 1, directed: 1 }], [live]], async () => {
    const input = reverse ? { sourceType: "resource" as const, sourceId: "4", targetType: "subject" as const, targetId: "哲学" }
      : { sourceType: "subject" as const, sourceId: "哲学", targetType: "resource" as const, targetId: "4" };
    const result = await edgeEvidence(input);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]!.evidenceId, "resources.4.subject");
    assert.equal(result.items[0]!.detailUrl, "/resources/db-resource-4");
  });
});

test("catalog sources preserve all four current types and hidden details stop before neighbor queries", async () => {
  await replies([[]], async (predicates) => {
    assert.equal((await loadPlatformSources(["journal:4"])).size, 0);
    assert.ok(!predicates[0]!.params.includes("journal"), "legacy graph journal nodes also represent databases, repositories and platforms");
    assert.ok(predicates[0]!.params.includes("published"));
  });
  for (const databaseType of ["journal", "database", "repository", "platform"]) await replies([[{ id: 4, title: "当前目录条目", subject: "哲学", summary: null, databaseType }]], async () => {
    const item = (await loadPlatformSources(["journal:4"])).get("journal:4")!;
    assert.equal(item.fields.databaseType, databaseType);
    assert.equal(item.detailUrl, "/journals/db-journal-4", "same existing byId-backed route supports current catalog type after a change");
  });
  await replies([[{ version: 7 }], [leaf], []], async () => {
    assert.equal(await nodeDetail({ nodeType: "resource", entityId: "4" }), null);
  });
});

test("local RAG resolves reverse derived edges to a live source rather than stale snapshot content", async () => {
  const area = { ...center, nodeType: "area", entityId: "逻辑学", label: "逻辑学", normalizedLabel: "逻辑学" };
  const expertNode = { ...leaf, nodeType: "expert", entityId: "9", label: "OLD_PRIVATE_LABEL", summary: "OLD_PRIVATE_SUMMARY", normalizedLabel: "测试专家" };
  const reverse = { ...edge, edgeType: "researches", evidenceId: "experts.9.researchAreas", evidenceText: "OLD_PRIVATE_EVIDENCE" };
  await replies([[{ version: 7 }], [area], [reverse], [expertNode], [{ id: 9, title: "当前公开专家", subject: "哲学", summary: "教授", institution: "测试大学", researchAreas: ["逻辑学"] }]], async () => {
    const result = await retrieveGraphContext({ query: "逻辑学", mode: "local" });
    assert.equal(result.available, true);
    assert.match(result.contextBlock, /experts\.9\.researchAreas/);
    assert.doesNotMatch(JSON.stringify(result), /OLD_PRIVATE/);
    assert.equal(result.evidence[0]!.title, "当前公开专家 → 逻辑学");
    assert.equal(result.citations[0]!.detailUrl, "/experts/db-expert-9");
  });
});

test("RAG citations use source identity, not title, and omit evidence excluded by the context budget", async () => {
  const nodes = [9, 10].map((id) => ({ ...leaf, id, nodeType: "expert", entityId: String(id), label: "同名专家", normalizedLabel: "同名专家" }));
  const live = [9, 10].map((id) => ({ id, title: "同名专家", subject: "哲学", summary: "教授", institution: "测试大学", researchAreas: [] }));
  await replies([[{ version: 7 }], nodes, [], live], async () => {
    const result = await retrieveGraphContext({ query: "同名专家", mode: "local" });
    assert.equal(result.citations.length, 2);
    assert.notDeepEqual(result.citations[0]!.source, result.citations[1]!.source);
  });
  await replies([[{ version: 7 }], [nodes[0]!], [], [{ ...live[0], summary: "超预算字段".repeat(300) }]], async () => {
    const result = await retrieveGraphContext({ query: "同名专家", mode: "local", maxChars: 300 });
    assert.equal(result.available, false);
    assert.deepEqual(result.citations, []);
    assert.deepEqual(result.evidence, []);
  });
});

test("global RAG selects communities from current public sources before limiting and ignores stored private summaries", async () => {
  const node = { ...leaf, nodeType: "expert", entityId: "9" };
  await replies([[{ version: 7 }], [{ communityId: 1, label: "OLD_PRIVATE_LABEL", summary: "OLD_PRIVATE_SUMMARY", size: 100 }], [node], [{ id: 9, title: "公开代表", subject: "哲学", summary: "当前公开内容", institution: "测试大学", researchAreas: [] }]], async (predicates) => {
    const result = await retrieveGraphContext({ query: "整体格局", mode: "global" });
    assert.equal(result.available, true);
    assert.doesNotMatch(JSON.stringify(result), /OLD_PRIVATE/);
    assert.equal(result.citations[0]!.title, "公开代表");
    assert.ok(predicates.some((query) => /normalized_label/.test(query.sql) && /EXISTS/.test(query.sql) && /subject_databases/.test(query.sql)));
    assert.ok(predicates.slice(1, 3).every((query) =>
      /current_community_edge/.test(query.sql) && /current_community_edge\.directed = 1/.test(query.sql)),
    "Global GraphRAG community and representative reads must reject stale projections");
    assert.ok(predicates.every((query) => !/graph_communities[^\n]*(label|summary)/.test(query.sql)),
      "withdrawn materialized community text must not influence public retrieval");
  });
});
