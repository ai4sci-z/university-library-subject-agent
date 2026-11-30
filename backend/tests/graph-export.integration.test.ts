import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("graph-export integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}

test("graph export audit and expansion use real isolated MySQL transactions", { skip: !enabled }, async (t) => {
  const [{ db, pool }, schema, { graphRouter }, { runtimeExportRouter }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("../src/api/graph.ts"), import("../src/api/runtime-export.ts")
  ]);
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  const databaseName = `graph_export_${randomUUID().replaceAll("-", "")}`;
  let connection: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await connection?.end();
      await root.query(`drop database if exists \`${databaseName}\``);
    } finally { await root.end(); await pool.end(); }
  });
  await root.query(`create database \`${databaseName}\``);
  for (const table of ["graph_builds", "graph_nodes", "graph_edges", "audit_logs", "resources", "subject_databases", "experts", "events", "frontier_news"]) {
    await root.query(`create table \`${databaseName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  connection = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: databaseName, timezone: "Z" });
  const isolated = drizzle(connection, { schema, mode: "default" });
  t.mock.method(pool, "query", connection.query.bind(connection));
  t.mock.method(pool, "execute", connection.execute.bind(connection));
  t.mock.method(pool, "getConnection", connection.getConnection.bind(connection));
  const { graphBuilds, graphNodes, graphEdges, auditLogs, subjectDatabases, experts } = schema;
  await isolated.insert(graphBuilds).values([
    { version: 7, status: "active", nodeCount: 4, edgeCount: 3 },
    { version: 8, status: "building", nodeCount: 1, edgeCount: 0 }
  ]);
  await isolated.insert(experts).values([2, 3, 4].map((id) => ({
    id, name: `expert-${id}`, title: "Professor", institution: "Fixture University", subject: "fixture", isActive: true
  })));
  await isolated.insert(graphNodes).values([
    { id: 1, graphVersion: 7, nodeType: "subject", entityId: "fixture", label: "parent" },
    ...[2, 3, 4].map((id) => ({ id, graphVersion: 7, nodeType: "expert", entityId: String(id), label: `expert-${id}`, degree: 5 - id, meta: { private: "PRIVATE_NODE" } })),
    { id: 5, graphVersion: 8, nodeType: "subject", entityId: "fixture", label: "replacement" }
  ]);
  await isolated.insert(graphEdges).values([2, 3, 4].map((dstId) => ({
    graphVersion: 7, srcId: 1, dstId, edgeType: "belongs_to",
    evidenceType: "db_field", evidenceId: `experts.${dstId}.subject`, evidenceText: "PRIVATE_EDGE"
  })));
  const declaration = { kind: "visible-subgraph" as const, format: "json" as const, graphVersion: 7,
    nodeCount: 4, edgeCount: 3, evidenceCount: 0, sha256: "a".repeat(64), digestUnavailable: false };
  const anonymous = graphRouter.createCaller({ user: null, authMethod: null });

  await t.test("four kinds persist bounded client declarations with server-derived anonymous/user/expert/admin identity", async () => {
    for (const role of [null, "user", "expert", "admin"] as const) {
      const requestId = `graph-fixture-${role ?? "anonymous"}`;
      const caller = graphRouter.createCaller({ user: role ? { id: 42, name: "fixture", role } : null, authMethod: role ? "local" : null, requestId });
      for (const input of [declaration,
        { ...declaration, kind: "visible-relations" as const, format: "csv" as const, nodeCount: 0 },
        ...["json", "csv"].map((format) => ({ ...declaration, kind: "search-evidence", format, nodeCount: 0, edgeCount: 0, evidenceCount: 1 }))]) {
        assert.equal((await caller.declareExport(input as typeof declaration)).contentVerified, false);
      }
      const records = await isolated.select().from(auditLogs).where(eq(auditLogs.requestId, requestId)).orderBy(asc(auditLogs.id));
      assert.equal(records.length, 4);
      assert.ok(records.every((row) => row.actorRole === (role ?? "anonymous") && row.actorId === (role ? 42 : null)));
      assert.ok(records.every((row) => row.outcome === "success" && row.action === "graph.export.client_declared"));
      assert.ok(records.every((row) => (row.afterValue as Record<string, unknown>).verification === "version_and_count_bounds_only"));
      assert.equal(JSON.stringify(records).includes("PRIVATE_"), false);
    }
    await anonymous.declareExport({ ...declaration, sha256: null, digestUnavailable: true });
    const records = await isolated.select().from(auditLogs).orderBy(asc(auditLogs.id));
    assert.deepEqual(records.at(-1)!.afterValue, { ...declaration, sha256: null, digestUnavailable: true,
      semantics: "client_export_intent", verification: "version_and_count_bounds_only" });
  });

  await t.test("audit insert failure rolls back success and returns only controlled failure metadata", async () => {
    await root.query(`create trigger \`${databaseName}\`.reject_graph_audit before insert on \`${databaseName}\`.audit_logs for each row begin if NEW.action = 'graph.export.client_declared' and NEW.outcome = 'success' then signal sqlstate '45000' set message_text = 'PRIVATE_TRIGGER_ERROR'; end if; end`);
    const before = await isolated.select().from(auditLogs);
    try {
      await assert.rejects(anonymous.declareExport(declaration), (error: unknown) => {
        assert.equal((error as { code: string }).code, "INTERNAL_SERVER_ERROR");
        assert.equal(String(error).includes("PRIVATE_TRIGGER_ERROR"), false);
        return true;
      });
      const after = await isolated.select().from(auditLogs).orderBy(asc(auditLogs.id));
      assert.equal(after.length, before.length + 1);
      assert.equal(after.at(-1)!.outcome, "failure");
      assert.equal(after.at(-1)!.reason, "INTERNAL_SERVER_ERROR");
      assert.equal(JSON.stringify(after).includes("PRIVATE_TRIGGER_ERROR"), false);
    } finally { await root.query(`drop trigger \`${databaseName}\`.reject_graph_audit`); }
  });

  await t.test("actual SQL expansion paginates a versioned neighborhood without private fields", async () => {
    for (const offset of [0, 1, 2, 3]) {
      const result = await anonymous.expandCluster({ graphVersion: 7, parentType: "subject", parentId: "fixture", nodeType: "expert", offset, limit: 1 });
      assert.equal(result.version, 7);
      assert.deepEqual(result.nodes.map((node) => node.key), offset < 3 ? [`expert:${offset + 2}`] : []);
      assert.equal(result.remaining, Math.max(0, 2 - offset));
      assert.equal(result.edges.length, result.nodes.length);
      assert.equal(JSON.stringify(result).includes("PRIVATE_"), false);
    }
  });

  await t.test("all four catalog types filter and terminate both runtime JSON/CSV exports", async () => {
    const types = ["database", "journal", "repository", "platform"] as const;
    await isolated.insert(subjectDatabases).values(types.flatMap((databaseType) => [1, 2].map((index) => ({ name: `catalog-${databaseType}-${index}`, databaseType, subject: "fixture" }))));
    const caller = runtimeExportRouter.createCaller({ user: { id: 42, name: "fixture", role: "admin" }, authMethod: "local" });
    const { parseCsv } = await import("../src/lib/csv-parser.ts");
    for (const resourceType of types) for (const format of ["json", "csv"] as const) {
      const ids = new Set<number>();
      for (const page of [1, 2, 3]) {
        const result = await caller.export({ object: "resourceSearch", resourceType, format, page, pageSize: 1 });
        const rows = result.format === "json" ? result.rows : parseCsv(result.csv);
        assert.equal(rows.length, page < 3 ? 1 : 0);
        assert.equal(result.hasMore, page === 1);
        assert.equal(result.nextPage, page === 1 ? 2 : null);
        for (const row of rows) { assert.equal(row.resourceType, resourceType); assert.equal(ids.has(Number(row.id)), false); ids.add(Number(row.id)); }
      }
      assert.equal(ids.size, 2);
    }
  });

  await t.test("expansion keeps its snapshot during activation and cleanup; subsequent old exports and expansions conflict", async (st) => {
    const transact = db.transaction.bind(db);
    st.mock.method(db, "transaction", (fn: Parameters<typeof db.transaction>[0], config: Parameters<typeof db.transaction>[1]) => transact(async (tx) => {
      // Pin the real repeatable-read snapshot before a separate connection retires and removes its rows.
      await tx.select().from(graphBuilds).where(eq(graphBuilds.status, "active"));
      await isolated.transaction(async (other) => {
        await other.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.version, 7));
        await other.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, 8));
        await other.delete(graphEdges).where(eq(graphEdges.graphVersion, 7));
        await other.delete(graphNodes).where(eq(graphNodes.graphVersion, 7));
      });
      return fn(tx);
    }, config));
    const result = await anonymous.expandCluster({ graphVersion: 7, parentType: "subject", parentId: "fixture", nodeType: "expert", limit: 3 });
    assert.equal(result.version, 7);
    assert.deepEqual(result.nodes.map((node) => node.key), ["expert:2", "expert:3", "expert:4"]);
    st.mock.restoreAll();
    await assert.rejects(anonymous.declareExport(declaration), { code: "CONFLICT" });
    await assert.rejects(anonymous.expandCluster({ graphVersion: 7, parentType: "subject", parentId: "fixture", nodeType: "expert" }), { code: "CONFLICT" });
    const fresh = await anonymous.expandCluster({ graphVersion: 8, parentType: "subject", parentId: "fixture", nodeType: "expert" });
    assert.deepEqual(fresh, { version: 8, nodes: [], edges: [], remaining: 0 });
  });
});
