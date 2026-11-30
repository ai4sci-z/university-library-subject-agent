import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("runtime-export integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}

test("SW25 active图谱节点与跨页关系可完整遍历，版本切换明确拒绝续页", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const [{ pool }, schema, { runtimeExportRouter, RUNTIME_EXPORT_DICTIONARY }, { parseCsv }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"),
    import("../src/api/runtime-export.ts"), import("../src/lib/csv-parser.ts")
  ]);
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  const databaseName = `runtime_export_${randomUUID().replaceAll("-", "")}`;
  const requestId = `runtime-export-audit-${randomUUID()}`;
  let connection: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await connection?.end();
      await root.query(`drop database if exists \`${databaseName}\``);
    } finally {
      await root.end();
      await pool.end();
    }
  });
  // Clone graph and audit structure; all test writes stay outside the shared test database.
  await root.query(`create database \`${databaseName}\``);
  for (const table of ["graph_builds", "graph_nodes", "graph_edges", "audit_logs", "resources", "subject_databases", "experts", "events", "frontier_news"]) {
    await root.query(`create table \`${databaseName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  connection = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: databaseName, timezone: "Z" });
  const isolated = drizzle(connection, { schema, mode: "default" });
  // Only the connection is substituted; all filters, ordering, joins and transactions run in MySQL.
  t.mock.method(pool, "query", connection.query.bind(connection));
  t.mock.method(pool, "execute", connection.execute.bind(connection));
  t.mock.method(pool, "getConnection", connection.getConnection.bind(connection));
  const { graphBuilds, graphNodes, graphEdges, resources, subjectDatabases, experts } = schema;
  const version = 7;
  const sentinel = "PRIVATE_GRAPH_CONTENT_MUST_NOT_EXPORT";
  await isolated.insert(graphBuilds).values([
    { version, status: "active", nodeCount: 4, edgeCount: 6, stats: { buildMode: "full", private: sentinel } },
    { version: 6, status: "retired" }, { version: 8, status: "building", stats: { buildMode: "incremental", baseVersion: version } }
  ]);
  await isolated.insert(resources).values({ id: 1, title: "resource", resourceType: "paper", subject: "fixture", status: "published" });
  await isolated.insert(experts).values({ id: 1, name: "expert", title: "Professor", institution: "Fixture University", subject: "fixture", isActive: true });
  await isolated.insert(subjectDatabases).values({ id: 1, name: "journal", databaseType: "journal", subject: "fixture", status: "published" });
  await isolated.insert(graphNodes).values([
    ...["resource", "expert", "journal"].map((nodeType) => ({
      graphVersion: version, nodeType, entityId: "1", label: nodeType,
      degree: 2, sourceType: "db_row", meta: { private: sentinel }, summary: sentinel
    })),
    { graphVersion: version, nodeType: "subject", entityId: "fixture", label: "subject", degree: 2, sourceType: "db_row", meta: { private: sentinel }, summary: sentinel },
    { graphVersion: 6, nodeType: "resource", entityId: "1", label: "retired" }
  ]);
  const nodes = await isolated.select().from(graphNodes).where(eq(graphNodes.graphVersion, version)).orderBy(asc(graphNodes.id));
  const edgePairs = [
    { source: 2, target: 3, evidenceId: "subject_databases.1.subject", directed: 1 },
    { source: 3, target: 2, evidenceId: "subject_databases.1.subject", directed: 0 },
    { source: 1, target: 3, evidenceId: "experts.1.subject", directed: 1 },
    { source: 3, target: 1, evidenceId: "experts.1.subject", directed: 0 },
    { source: 0, target: 3, evidenceId: "resources.1.subject", directed: 1 },
    { source: 3, target: 0, evidenceId: "resources.1.subject", directed: 0 }
  ];
  await isolated.insert(graphEdges).values(edgePairs.map(({ source, target, evidenceId, directed }) => ({
    graphVersion: version, srcId: nodes[source!]!.id, dstId: nodes[target!]!.id,
    edgeType: "belongs_to", evidenceType: "db_field", evidenceText: sentinel, evidenceId, directed
  })));
  const caller = runtimeExportRouter.createCaller({ user: { id: 7, name: "导出测试管理员", role: "admin" }, authMethod: "local", requestId });
  const expectedKeys = nodes.map((node) => `${node.nodeType}:${node.entityId}`);
  const expectedEdges = edgePairs.map(({ source, target }) => `${expectedKeys[source!]}->${expectedKeys[target!]}:belongs_to`).sort();
  const columns = RUNTIME_EXPORT_DICTIONARY.find((object) => object.key === "visibleGraph")!.fields.map((field) => field.name);

  await t.test("pageSize=1/2/3/1000 的满页、混合页、边专用页均可完整遍历", async () => {
    for (const pageSize of [1, 2, 3, 1000]) {
      const all: Record<string, unknown>[] = [];
      // Fixed traversal first proves the original missing-edge defect without relying on new metadata.
      for (let page = 1; page <= Math.ceil(10 / pageSize); page++) {
        const result = await caller.export({ object: "visibleGraph", graphVersion: version, pageSize, page });
        assert.equal(result.format, "json");
        assert.equal(Object.hasOwn(result, "auditSnapshotId"), false);
        if (result.format !== "json") throw new Error("Expected JSON");
        assert.ok(result.rows.every((row) => row.exportedAt === result.exportedAt));
        all.push(...result.rows);
      }
      assert.equal(all.filter((row) => row.recordType === "edge").length, 6, "满页节点之后仍须导出全部双向关系");
      assert.deepEqual(all.filter((row) => row.recordType === "node").map((row) => row.nodeKey), expectedKeys);
      assert.deepEqual(all.filter((row) => row.recordType === "edge").map((row) => `${row.sourceNodeKey}->${row.targetNodeKey}:${row.edgeType}`).sort(), expectedEdges);
      assert.equal(new Set(all.map((row) => row.recordType === "node" ? row.nodeKey : `${row.sourceNodeKey}->${row.targetNodeKey}:${row.edgeType}`)).size, 10);
      for (const row of all) {
        assert.equal(row.graphVersion, version);
        assert.deepEqual(Object.keys(row), columns);
      }
      assert.equal(JSON.stringify(all).includes(sentinel), false);

      let page: number | null = 1;
      let traversed = 0;
      while (page !== null) {
        assert.ok(page <= Math.ceil(10 / pageSize), "续页必须可终止");
        const result = await caller.export({ object: "visibleGraph", graphVersion: version, pageSize, page });
        traversed += result.rowCount;
        assert.equal(result.hasMore, traversed < 10);
        assert.equal(result.truncated, result.hasMore);
        assert.equal(result.nextPage, traversed < 10 ? page + 1 : null);
        page = result.nextPage!;
      }
      assert.equal(traversed, 10);
    }
  });

  await t.test("同页重读稳定，CSV与JSON字段一致且边不依赖同页节点", async () => {
    const input = { object: "visibleGraph" as const, graphVersion: version, pageSize: 2, page: 3 };
    const first = await caller.export(input);
    const repeated = await caller.export(input);
    const csv = await caller.export({ ...input, format: "csv" });
    assert.equal(first.format, "json");
    assert.equal(csv.format, "csv");
    assert.equal(Object.hasOwn(csv, "auditSnapshotId"), false);
    if (first.format !== "json" || repeated.format !== "json" || csv.format !== "csv") throw new Error("Wrong format");
    assert.equal(first.rowCount, 2);
    const withoutExportTime = (rows: Record<string, unknown>[]) => rows.map(({ exportedAt, ...row }) => row);
    assert.deepEqual(withoutExportTime(first.rows), withoutExportTime(repeated.rows));
    assert.ok(first.rows.every((row) => row.exportedAt === first.exportedAt));
    assert.ok(repeated.rows.every((row) => row.exportedAt === repeated.exportedAt));
    assert.ok(first.rows.every((row) => row.recordType === "edge"));
    const decoded = parseCsv(csv.csv);
    assert.deepEqual(decoded.map((row) => row.sourceNodeKey), first.rows.map((row) => row.sourceNodeKey));
    assert.deepEqual(Object.keys(decoded[0]!), columns);
    assert.ok(decoded.every((row) => row.exportedAt === csv.exportedAt));
    assert.ok(decoded.every((row) => row.source === "graph_edges"));
    assert.equal(csv.csv.includes(sentinel), false);
    const exhausted = await caller.export({ ...input, page: 6 });
    assert.equal(exhausted.rowCount, 0);
    assert.equal(exhausted.hasMore, false);
    assert.equal(exhausted.nextPage, null);
  });

  await t.test("续页必须绑定版本，retired/building/不存在的版本拒绝成功空包", async () => {
    await assert.rejects(caller.export({ object: "visibleGraph", page: 2 }), { code: "PRECONDITION_FAILED" });
    for (const graphVersion of [6, 8, 99]) {
      await assert.rejects(caller.export({ object: "visibleGraph", graphVersion }), { code: "CONFLICT" });
    }
  });

  await t.test("跨版本或悬空关系明确拒绝，不能静默丢边或泄露旧版本节点", async () => {
    const [edge] = await isolated.select().from(graphEdges).where(eq(graphEdges.graphVersion, version)).limit(1);
    const [retired] = await isolated.select().from(graphNodes).where(eq(graphNodes.graphVersion, 6)).limit(1);
    try {
      for (const dstId of [retired!.id, 2_000_000_000]) {
        await isolated.update(graphEdges).set({ dstId }).where(eq(graphEdges.id, edge!.id));
        await assert.rejects(caller.export({ object: "visibleGraph", graphVersion: version }), { code: "PRECONDITION_FAILED" });
      }
    } finally {
      await isolated.update(graphEdges).set({ dstId: edge!.dstId }).where(eq(graphEdges.id, edge!.id));
    }
  });

  await t.test("原子切换active后旧续页立即冲突，新首页只返回新版本", async () => {
    await caller.export({ object: "visibleGraph", pageSize: 2 });
    await isolated.transaction(async (tx) => {
      await tx.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.version, version));
      await tx.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, 8));
    });
    await assert.rejects(caller.export({ object: "visibleGraph", graphVersion: version, pageSize: 2, page: 2 }), { code: "CONFLICT" });
    const fresh = await caller.export({ object: "visibleGraph" });
    assert.equal(fresh.graphVersion, 8);
    assert.equal(fresh.rowCount, 0);
    assert.equal(fresh.hasMore, false);
    assert.equal(fresh.nextPage, null);
  });

  await t.test("多个active拒绝歧义，没有active仅允许未绑定版本的空首页", async () => {
    await isolated.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, version));
    await assert.rejects(caller.export({ object: "visibleGraph" }), { code: "PRECONDITION_FAILED" });
    await isolated.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.status, "active"));
    await assert.rejects(caller.export({ object: "visibleGraph", graphVersion: 8 }), { code: "CONFLICT" });
    const empty = await caller.export({ object: "visibleGraph" });
    assert.equal(empty.graphVersion, null);
    assert.equal(empty.rowCount, 0);
    assert.equal(empty.hasMore, false);
    assert.equal(empty.nextPage, null);
  });

  await t.test("运行过程导出会写入管理员可对账的安全审计事件", async () => {
    const audits = await isolated.select({ actorId: schema.auditLogs.actorId, actorRole: schema.auditLogs.actorRole, action: schema.auditLogs.action, targetType: schema.auditLogs.targetType, outcome: schema.auditLogs.outcome, reason: schema.auditLogs.reason })
      .from(schema.auditLogs).where(eq(schema.auditLogs.requestId, requestId));
    assert.ok(audits.some((row) => row.action === "runtime.export" && row.targetType === "runtime_export"));
    assert.ok(audits.every((row) => row.actorId === 7 && row.actorRole === "admin"));
    assert.ok(audits.some((row) => row.outcome === "success"));
    assert.ok(audits.some((row) => row.outcome === "failure" && row.reason === "CONFLICT"));
  });
});
