import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { TRPCError } from "@trpc/server";
import { and, eq, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { GraphBuildError, graphBuildLockName } from "../src/lib/graph-incremental.ts";
import type { GraphBuildResult, GraphValidationFailureReport } from "../src/lib/graph-build.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("graph integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}

test("graph builds use real snapshots, transaction hooks, and fenced database ownership", { skip: !enabled, timeout: 60_000 }, async (t) => {
  const { pool } = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const builds = await import("../src/lib/graph-build.ts");
  const queries = await import("../src/lib/graph-query.ts");
  const { graphRouter } = await import("../src/api/graph.ts");
  const { runtimeExportRouter } = await import("../src/api/runtime-export.ts");
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  const databaseName = `graph_build_${randomUUID().replaceAll("-", "")}`;
  let isolatedPool: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    builds.invalidateGraphVersionCache();
    try {
      await isolatedPool?.end();
      await root.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
    } finally {
      await root.end();
      await pool.end();
    }
  });
  await root.query(`CREATE DATABASE \`${databaseName}\``);
  for (const table of ["experts", "subject_databases", "resources", "events", "frontier_news", "graph_builds", "graph_nodes", "graph_edges", "graph_communities", "audit_logs"]) {
    await root.query(`CREATE TABLE \`${databaseName}\`.\`${table}\` LIKE subject_agent_test.\`${table}\``);
  }
  isolatedPool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: databaseName, timezone: "Z", connectionLimit: 8 });
  const database = drizzle(isolatedPool, { schema, mode: "default" });
  // Substitute only the database connection. Collection, SQL, derivation and commits are real.
  t.mock.method(pool, "query", isolatedPool.query.bind(isolatedPool));
  t.mock.method(pool, "execute", isolatedPool.execute.bind(isolatedPool));
  t.mock.method(pool, "getConnection", isolatedPool.getConnection.bind(isolatedPool));
  const { resources, experts, events, frontierNews, subjectDatabases, graphBuilds, graphNodes, graphEdges, graphCommunities, auditLogs } = schema;
  await database.insert(resources).values([
    { id: 1, title: "Published paper", resourceType: "paper", subject: "Math", author: "Author One", status: "published" },
    { id: 2, title: "Draft paper", resourceType: "paper", subject: "Math", status: "draft" }
  ]);
  await database.insert(experts).values([
    { id: 1, name: "Author One", title: "Professor", institution: "University", subject: "Math", researchAreas: ["Algebra"] },
    { id: 2, name: "Inactive", title: "Professor", institution: "University", subject: "Math", isActive: false }
  ]);
  await database.insert(events).values([
    { id: 1, title: "Seminar", eventType: "seminar", subject: "Math", location: "Room", startsAt: new Date("2026-09-01T00:00:00Z"), status: "published", organizer: "University" },
    { id: 2, title: "Draft seminar", eventType: "seminar", subject: "Math", location: "Room", startsAt: new Date("2026-09-01T00:00:00Z"), status: "draft" }
  ]);
  await database.insert(frontierNews).values([
    { id: 1, title: "Hot news", newsType: "news", subject: "Math", summary: "News", hot: true },
    { id: 2, title: "Other news", newsType: "news", subject: "Math", summary: "News", hot: false },
    { id: 3, title: "Draft hot news", newsType: "news", subject: "Math", summary: "News", hot: true, status: "draft" }
  ]);
  await database.insert(subjectDatabases).values([
    { id: 1, name: "Journal", subject: "Math", databaseType: "journal", status: "published" },
    { id: 2, name: "Draft journal", subject: "Math", databaseType: "journal", status: "draft" }
  ]);
  const currentActive = async () => (await database.select().from(graphBuilds).where(eq(graphBuilds.status, "active")))[0]!;
  const buildRow = async (id: number) => (await database.select().from(graphBuilds).where(eq(graphBuilds.id, id)))[0]!;
  const nextVersion = async () => Number((await database.select({ value: sql<number>`max(${graphBuilds.version})` }).from(graphBuilds))[0]?.value ?? 0) + 1;
  const diagnosedAttempts = new Map<number, GraphValidationFailureReport>();
  let first: GraphBuildResult;

  const graphCaller = (requestId: string) => graphRouter.createCaller({
    user: null, authMethod: null, requestId
  } as never);
  const exportVisibleGraph = async (requestId: string) => {
    const admin = runtimeExportRouter.createCaller({
      user: { id: 1, name: "Admin", role: "admin" }, authMethod: "local", requestId
    } as never);
    const result = await admin.export({ object: "visibleGraph", graphVersion: (await currentActive()).version, pageSize: 1000, page: 1 });
    assert.equal(result.format, "json");
    if (result.format !== "json") throw new Error("Expected JSON graph export");
    return result.rows;
  };
  const relationKey = (source: string, target: string, edgeType: string) =>
    `${[source, target].sort().join("<->")}:${edgeType}`;
  const exportedRelationKeys = (rows: Awaited<ReturnType<typeof exportVisibleGraph>>) => new Set(rows.flatMap((row) =>
    row.recordType === "edge" && row.sourceNodeKey && row.targetNodeKey && row.edgeType
      ? [relationKey(row.sourceNodeKey, row.targetNodeKey, row.edgeType)]
      : []
  ));

  await t.test("source counts and published filters match real rows; audit and activation commit together", async () => {
    let attemptId = 0;
    first = await builds.syncGraphIncrementally(undefined, {
      onStarted: async (attempt) => {
        attemptId = attempt.id;
        assert.equal((await buildRow(attempt.id)).status, "building");
      },
      onCommit: async (tx, result) => {
        assert.equal((await buildRow(attemptId)).status, "building");
        await tx.insert(auditLogs).values({ action: "graph-test-first", targetType: "graph", afterValue: result.updateReport });
        assert.equal((await database.select().from(auditLogs)).length, 0, "uncommitted audit must not escape");
      }
    });
    assert.deepEqual(first.updateReport.sourceCounts, { experts: 2, subject_databases: 2, resources: 2, events: 2, frontier_news: 3 });
    assert.equal(first.updateReport.processedCount, 5);
    assert.equal(first.updateReport.failedCount, 0);
    assert.equal(first.updateReport.validation.valid, true);
    const nodes = await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, first.version));
    const edges = await database.select().from(graphEdges).where(eq(graphEdges.graphVersion, first.version));
    assert.equal(first.nodeCount, nodes.length);
    assert.equal(first.edgeCount, edges.length);
    assert.equal(first.updateReport.changes.edges.added * 2, edges.length);
    assert.equal(first.updateReport.changes.nodes.added, nodes.length);
    assert.ok(!nodes.some((node) => ["Draft paper", "Draft seminar", "Inactive", "Other news", "Draft hot news", "Draft journal"].includes(node.label)));
    const resourceNode = nodes.find((node) => node.nodeType === "resource" && node.entityId === "1")!;
    const subjectNode = nodes.find((node) => node.nodeType === "subject" && node.entityId === "Math")!;
    const expertNode = nodes.find((node) => node.nodeType === "expert" && node.entityId === "1")!;
    assert.ok(edges.some((edge) => edge.directed === 1 && edge.srcId === resourceNode.id && edge.dstId === subjectNode.id
      && edge.edgeType === "belongs_to" && edge.evidenceType === "db_field" && edge.evidenceId === "resources.1.subject"));
    assert.ok(edges.some((edge) => edge.directed === 1 && edge.srcId === resourceNode.id && edge.dstId === expertNode.id
      && edge.edgeType === "authored_by" && edge.evidenceType === "field_match" && edge.evidenceId === "resources.1.author"));
    assert.deepEqual((await database.select().from(auditLogs))[0]?.afterValue, first.updateReport);
    assert.deepEqual((await buildRow(attemptId)).stats && ((await buildRow(attemptId)).stats as Record<string, unknown>).updateReport, first.updateReport);
  });

  await t.test("withdrawn direct sources disappear from every public graph surface without rebuilding", async () => {
    const privateLabels = ["Published paper", "Author One", "Seminar", "Journal", "Hot news"];
    const privateKeys = new Set(["resource:1", "expert:1", "event:1", "journal:1", "news:1"]);
    await database.update(graphCommunities).set({ label: "WITHDRAWN_PRIVATE_LABEL", summary: "WITHDRAWN_PRIVATE_SUMMARY" })
      .where(eq(graphCommunities.graphVersion, first.version));
    await database.update(resources).set({ status: "draft" }).where(eq(resources.id, 1));
    await database.update(experts).set({ isActive: false }).where(eq(experts.id, 1));
    await database.update(events).set({ status: "archived" }).where(eq(events.id, 1));
    await database.update(subjectDatabases).set({ status: "draft" }).where(eq(subjectDatabases.id, 1));
    await database.update(frontierNews).set({ status: "published", hot: false }).where(eq(frontierNews.id, 1));
    try {
      const anonymous = graphCaller("graph-visibility-anonymous");
      for (const query of privateLabels) {
        assert.deepEqual((await anonymous.searchNodes({ query, limit: 10 })).items, []);
      }

      const neighborhood = await anonymous.neighborhood({ centerType: "subject", centerId: "Math", depth: 2, minDegree: 1, maxNodes: 100 });
      assert.deepEqual(neighborhood.nodes, [], "a derived subject with no current public source must disappear");
      assert.deepEqual(neighborhood.edges, []);

      const communities = await anonymous.communities({ minSize: 1, limit: 30 });
      assert.doesNotMatch(JSON.stringify(communities), /WITHDRAWN_PRIVATE|Published paper|Hot news|Journal/);
      for (const item of communities.items) {
        const detail = await anonymous.community({ communityId: item.communityId, nodeLimit: 100 });
        assert.ok(detail?.nodes.every((node) => !privateKeys.has(node.key)));
        assert.doesNotMatch(JSON.stringify(detail), /WITHDRAWN_PRIVATE|Published paper|Hot news|Journal/);
      }

      const expansion = await anonymous.expandCluster({ graphVersion: first.version, parentType: "subject", parentId: "Math", nodeType: "resource", offset: 0, limit: 30 });
      assert.deepEqual(expansion.nodes, []);
      assert.deepEqual(expansion.edges, []);
      assert.equal(expansion.remaining, 0);
      assert.equal((await anonymous.shortestPath({ fromType: "subject", fromId: "Math", toType: "resource", toId: "1" })).found, false);
      assert.equal(await anonymous.nodeDetail({ nodeType: "resource", entityId: "1" }), null);

      const overview = await anonymous.overview();
      assert.equal(overview.nodesByType.resource ?? 0, 0);
      assert.equal(overview.nodesByType.expert ?? 0, 0);
      assert.equal(overview.nodesByType.event ?? 0, 0);
      assert.equal(overview.nodesByType.journal ?? 0, 0);
      assert.equal(overview.nodesByType.news ?? 0, 0);
      assert.equal(overview.nodesByType.subject ?? 0, 0);
      assert.equal(overview.nodesByType.area ?? 0, 0);
      assert.equal(overview.nodesByType.institution ?? 0, 0);

      const rag = await anonymous.ragSearch({ query: "Hot news", mode: "local" });
      assert.equal(rag.available, false, "a no-longer-hot news node must not seed public GraphRAG");

      const legacy = await anonymous.subjectMap({ subject: "Math", depth: 4, scale: 10 });
      assert.ok(legacy.nodes.every((node) => !privateLabels.includes(node.label)));

      const exportedRows = await exportVisibleGraph("graph-visibility-export");
      assert.doesNotMatch(JSON.stringify(exportedRows), /Published paper|Author One|Seminar|Hot news|Journal|WITHDRAWN_PRIVATE/);
      const visibleKeys = new Set(exportedRows.filter((row) => row.recordType === "node").map((row) => row.nodeKey));
      assert.ok([...privateKeys].every((key) => !visibleKeys.has(key)));
      for (const row of exportedRows.filter((item) => item.recordType === "edge")) {
        assert.ok(visibleKeys.has(row.sourceNodeKey), `missing exported source ${String(row.sourceNodeKey)}`);
        assert.ok(visibleKeys.has(row.targetNodeKey), `missing exported target ${String(row.targetNodeKey)}`);
      }
    } finally {
      await database.update(resources).set({ status: "published" }).where(eq(resources.id, 1));
      await database.update(experts).set({ isActive: true }).where(eq(experts.id, 1));
      await database.update(events).set({ status: "published" }).where(eq(events.id, 1));
      await database.update(subjectDatabases).set({ status: "published" }).where(eq(subjectDatabases.id, 1));
      await database.update(frontierNews).set({ status: "published", hot: true }).where(eq(frontierNews.id, 1));
    }
  });

  await t.test("derived nodes disappear from every public surface when their only current source is withdrawn", async () => {
    const expertId = 91;
    const derived = [
      { nodeType: "subject" as const, entityId: "Orphan Visibility Subject" },
      { nodeType: "institution" as const, entityId: "Orphan Visibility Institution" },
      { nodeType: "area" as const, entityId: "Orphan Visibility Area" }
    ];
    await database.insert(experts).values({
      id: expertId, name: "Orphan Visibility Expert", title: "Professor",
      institution: derived[1].entityId, subject: derived[0].entityId,
      researchAreas: [derived[2].entityId], isActive: true
    });
    try {
      const materialized = await builds.syncGraphIncrementally();
      assert.equal(materialized.status, "active");
      const anonymous = graphCaller("graph-derived-visibility");
      const overviewBefore = await anonymous.overview();
      for (const node of derived) {
        assert.ok((await anonymous.searchNodes({ query: node.entityId, limit: 10 })).items.some((item) => item.key === `${node.nodeType}:${node.entityId}`),
          `${node.nodeType} fixture must be materialized before its only source is withdrawn`);
      }

      await database.update(experts).set({ isActive: false }).where(eq(experts.id, expertId));

      const searchEntries = await Promise.all(derived.map(async (node) => [
        `${node.nodeType}:${node.entityId}`,
        (await anonymous.searchNodes({ query: node.entityId, limit: 10 })).items.some((item) => item.key === `${node.nodeType}:${node.entityId}`)
      ] as const));
      const overviewAfter = await anonymous.overview();
      const communities = await anonymous.communities({ minSize: 1, limit: 500 });
      const communityDetails = await Promise.all(communities.items.map((item) =>
        anonymous.community({ communityId: item.communityId, nodeLimit: 100 })));
      const communityKeys = new Set(communityDetails.flatMap((detail) => detail?.nodes.map((node) => node.key) ?? []));
      const detailEntries = await Promise.all(derived.map(async (node) => [
        `${node.nodeType}:${node.entityId}`,
        await anonymous.nodeDetail(node)
      ] as const));
      const exportedRows = await exportVisibleGraph("graph-derived-visibility-export");
      const exportedKeys = new Set(exportedRows.flatMap((row) => row.recordType === "node" && row.nodeKey ? [row.nodeKey] : []));
      const derivedKeys = derived.map((node) => `${node.nodeType}:${node.entityId}`);

      assert.deepEqual({
        searchRetained: searchEntries.filter(([, retained]) => retained).map(([key]) => key),
        overviewCounts: Object.fromEntries(derived.map((node) => [node.nodeType, overviewAfter.nodesByType[node.nodeType] ?? 0])),
        communityRetained: derivedKeys.filter((key) => communityKeys.has(key)),
        detailRetained: detailEntries.filter(([, detail]) => detail !== null).map(([key]) => key),
        exportRetained: derivedKeys.filter((key) => exportedKeys.has(key))
      }, {
        searchRetained: [],
        overviewCounts: Object.fromEntries(derived.map((node) => [node.nodeType, (overviewBefore.nodesByType[node.nodeType] ?? 0) - 1])),
        communityRetained: [],
        detailRetained: [],
        exportRetained: []
      });
    } finally {
      await database.delete(experts).where(eq(experts.id, expertId));
      await builds.syncGraphIncrementally();
    }
  });

  await t.test("field edits invalidate stale public relations everywhere without rebuilding", async () => {
    const expertId = 92;
    const resourceId = 92;
    const eventId = 92;
    const oldSubject = "Stale Relation Subject";
    const oldInstitution = "Stale Relation Institution";
    const oldExpertArea = "Stale Expert Area";
    const oldResourceTag = "Stale Resource Tag";
    const expertKey = `expert:${expertId}`;
    const resourceKey = `resource:${resourceId}`;
    const eventKey = `event:${eventId}`;
    const staleRelations = [
      { sourceType: "resource" as const, sourceId: String(resourceId), sourceKey: resourceKey, targetType: "subject" as const, targetId: oldSubject, targetKey: `subject:${oldSubject}`, edgeType: "belongs_to" },
      { sourceType: "resource" as const, sourceId: String(resourceId), sourceKey: resourceKey, targetType: "expert" as const, targetId: String(expertId), targetKey: expertKey, edgeType: "authored_by" },
      { sourceType: "resource" as const, sourceId: String(resourceId), sourceKey: resourceKey, targetType: "area" as const, targetId: oldResourceTag, targetKey: `area:${oldResourceTag}`, edgeType: "tagged" },
      { sourceType: "expert" as const, sourceId: String(expertId), sourceKey: expertKey, targetType: "institution" as const, targetId: oldInstitution, targetKey: `institution:${oldInstitution}`, edgeType: "affiliated_with" },
      { sourceType: "expert" as const, sourceId: String(expertId), sourceKey: expertKey, targetType: "area" as const, targetId: oldExpertArea, targetKey: `area:${oldExpertArea}`, edgeType: "researches" },
      { sourceType: "expert" as const, sourceId: String(expertId), sourceKey: expertKey, targetType: "area" as const, targetId: oldResourceTag, targetKey: `area:${oldResourceTag}`, edgeType: "researches" },
      { sourceType: "event" as const, sourceId: String(eventId), sourceKey: eventKey, targetType: "institution" as const, targetId: oldInstitution, targetKey: `institution:${oldInstitution}`, edgeType: "hosted_by" }
    ];
    const staleKeys = staleRelations.map((item) => relationKey(item.sourceKey, item.targetKey, item.edgeType)).sort();
    await database.insert(experts).values({
      id: expertId, name: "Stale Relation Author", title: "Professor", institution: oldInstitution,
      subject: oldSubject, researchAreas: [oldExpertArea, oldResourceTag], isActive: true
    });
    await database.insert(resources).values({
      id: resourceId, title: "Stale Relation Resource", resourceType: "paper", subject: oldSubject,
      author: "Stale Relation Author", tags: [oldResourceTag], status: "published"
    });
    await database.insert(events).values({
      id: eventId, title: "Stale Relation Event", eventType: "seminar", subject: oldSubject,
      location: "Room", startsAt: new Date("2026-09-01T00:00:00Z"), status: "published",
      organizer: `${oldInstitution}·Library`
    });
    try {
      const materialized = await builds.syncGraphIncrementally();
      assert.equal(materialized.status, "active");
      const anonymous = graphCaller("graph-stale-relations");
      const overviewBefore = await anonymous.overview();
      const exportedBefore = exportedRelationKeys(await exportVisibleGraph("graph-stale-relations-before"));
      assert.deepEqual(staleKeys.filter((key) => exportedBefore.has(key)), staleKeys,
        "all stale-relation fixtures must exist before live fields are edited");
      const fixtureNodes = await database.select({ communityId: graphNodes.communityId }).from(graphNodes).where(and(
        eq(graphNodes.graphVersion, materialized.version),
        or(
          and(eq(graphNodes.nodeType, "resource"), eq(graphNodes.entityId, String(resourceId))),
          and(eq(graphNodes.nodeType, "expert"), eq(graphNodes.entityId, String(expertId))),
          and(eq(graphNodes.nodeType, "event"), eq(graphNodes.entityId, String(eventId)))
        )
      ));
      const staleCommunityIds = new Set(fixtureNodes.flatMap((node) =>
        node.communityId === null ? [] : [node.communityId]));
      assert.ok(staleCommunityIds.size > 0, "field-edit fixtures must belong to a materialized community");
      const communitiesBefore = await anonymous.communities({ minSize: 1, limit: 500 });
      assert.ok([...staleCommunityIds].every((communityId) =>
        communitiesBefore.items.some((community) => community.communityId === communityId)));

      await database.update(resources).set({
        subject: "Current Relation Subject", author: "Replacement Author", tags: ["Current Resource Tag"]
      }).where(eq(resources.id, resourceId));
      await database.update(experts).set({
        institution: "Current Relation Institution", researchAreas: ["Current Expert Area"]
      }).where(eq(experts.id, expertId));
      await database.update(events).set({ organizer: "Current Relation Organizer·Library" })
        .where(eq(events.id, eventId));

      const neighborhood = await anonymous.neighborhood({
        centerType: "resource", centerId: String(resourceId), depth: 2, minDegree: 1, maxNodes: 100
      });
      const neighborhoodKeys = new Set(neighborhood.edges.map((edge) => relationKey(edge.source, edge.target, edge.edgeType)));
      const paths = await Promise.all(staleRelations.map(async (relation) => [
        relationKey(relation.sourceKey, relation.targetKey, relation.edgeType),
        (await anonymous.shortestPath({
          fromType: relation.sourceType, fromId: relation.sourceId,
          toType: relation.targetType, toId: relation.targetId
        })).found
      ] as const));
      const expansions = await Promise.all(staleRelations.map((relation) => anonymous.expandCluster({
        graphVersion: materialized.version,
        parentType: relation.sourceType, parentId: relation.sourceId,
        nodeType: relation.targetType, offset: 0, limit: 30
      })));
      const expansionKeys = new Set(expansions.flatMap((result) => result.edges.map((edge) => relationKey(edge.source, edge.target, edge.edgeType))));
      const evidence = await Promise.all(staleRelations.map(async (relation) => [
        relationKey(relation.sourceKey, relation.targetKey, relation.edgeType),
        (await anonymous.edgeEvidence({
          sourceType: relation.sourceType, sourceId: relation.sourceId,
          targetType: relation.targetType, targetId: relation.targetId
        })).items.length
      ] as const));
      const overviewAfter = await anonymous.overview();
      const exportedAfter = exportedRelationKeys(await exportVisibleGraph("graph-stale-relations-after"));
      const communitiesAfter = await anonymous.communities({ minSize: 1, limit: 500 });
      const communityDetailsAfter = await Promise.all([...staleCommunityIds].map((communityId) =>
        anonymous.community({ communityId, nodeLimit: 100 })));
      const globalRagAfter = await anonymous.ragSearch({
        query: "Stale Relation Resource 整体格局", mode: "global"
      });
      const globalCommunityKeys = new Set(globalRagAfter.evidence.flatMap((item) =>
        item.sourceKeys.filter((key) => key.startsWith("community:"))));

      assert.deepEqual({
        neighborhoodRetained: staleKeys.filter((key) => neighborhoodKeys.has(key)),
        pathsFound: paths.filter(([, found]) => found).map(([key]) => key).sort(),
        expansionsRetained: staleKeys.filter((key) => expansionKeys.has(key)),
        overviewEdgeCount: overviewAfter.edgeCount,
        evidenceCounts: Object.fromEntries(evidence),
        exportRetained: staleKeys.filter((key) => exportedAfter.has(key)),
        listedStaleCommunities: communitiesAfter.items.filter((community) =>
          staleCommunityIds.has(community.communityId)).map((community) => community.communityId),
        staleCommunityDetails: communityDetailsAfter,
        globalStaleCommunities: [...staleCommunityIds].filter((communityId) =>
          globalCommunityKeys.has(`community:${communityId}`))
      }, {
        neighborhoodRetained: [],
        pathsFound: [],
        expansionsRetained: [],
        overviewEdgeCount: overviewBefore.edgeCount - staleRelations.length * 2,
        evidenceCounts: Object.fromEntries(staleKeys.map((key) => [key, 0])),
        exportRetained: [],
        listedStaleCommunities: [],
        staleCommunityDetails: [...staleCommunityIds].map(() => null),
        globalStaleCommunities: []
      });
    } finally {
      await database.delete(events).where(eq(events.id, eventId));
      await database.delete(resources).where(eq(resources.id, resourceId));
      await database.delete(experts).where(eq(experts.id, expertId));
      await builds.syncGraphIncrementally();
    }
  });

  await t.test("full rebuild computes actual before/after changes and noop remains observable", async () => {
    const full = await builds.buildGraph();
    assert.notEqual(full.version, first.version);
    assert.equal(full.updateReport.changes.changed, false);
    assert.equal(full.updateReport.changes.nodes.added, 0);
    assert.equal(full.updateReport.changes.edges.added, 0);
    const noop = await builds.syncGraphIncrementally(undefined, { onCommit: async (tx, result) => {
      assert.equal(result.status, "noop");
      await tx.insert(auditLogs).values({ action: "graph-test-noop", targetType: "graph", afterValue: result.updateReport });
    } });
    assert.equal(noop.status, "noop");
    assert.equal(noop.version, full.version);
    assert.equal(noop.fingerprint, full.fingerprint);
    const status = await queries.graphBuildStatus();
    assert.equal(status.activeVersion, full.version);
    assert.equal(status.latest?.version, noop.attemptVersion);
    assert.equal(status.latest?.status, "noop");
    assert.equal(status.latest?.baseVersion, full.version);
    assert.equal(status.latest?.failed, false);
    assert.match(status.latest?.fingerprint ?? "", /^[a-f0-9]{64}$/);
  });

  await t.test("same-name experts in the same subject remain ambiguous and do not create an author edge", async () => {
    await database.insert(experts).values([
      { id: 3, name: "Shared Author", title: "Professor", institution: "University A", subject: "Math" },
      { id: 4, name: "Shared Author", title: "Professor", institution: "University B", subject: "Math" }
    ]);
    await database.insert(resources).values({
      id: 3, title: "Ambiguous author paper", resourceType: "paper", subject: "Math", author: "Shared Author", status: "published"
    });
    try {
      const ambiguous = await builds.syncGraphIncrementally();
      assert.equal(ambiguous.status, "active");
      assert.equal(ambiguous.stats.authorMatched, 1);
      assert.equal(ambiguous.stats.authorAmbiguous, 1);
      const nodes = await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, ambiguous.version));
      const edges = await database.select().from(graphEdges).where(eq(graphEdges.graphVersion, ambiguous.version));
      const ambiguousResource = nodes.find((node) => node.nodeType === "resource" && node.entityId === "3")!;
      assert.ok(ambiguousResource);
      assert.equal(edges.filter((edge) => edge.edgeType === "authored_by"
        && (edge.srcId === ambiguousResource.id || edge.dstId === ambiguousResource.id)).length, 0);
    } finally {
      await database.delete(resources).where(eq(resources.id, 3));
      await database.delete(experts).where(eq(experts.id, 3));
      await database.delete(experts).where(eq(experts.id, 4));
      const restored = await builds.syncGraphIncrementally();
      assert.equal(restored.status, "active");
      assert.equal(restored.stats.authorAmbiguous, 0);
    }
  });

  for (const mode of ["full", "noop"] as const) {
    await t.test(`${mode} callback failure rolls back audit and activation and stores only a safe error`, async () => {
      const previous = await currentActive();
      let attemptId = 0;
      const build = mode === "full" ? builds.buildGraph : builds.syncGraphIncrementally;
      await assert.rejects(build(undefined, {
        onStarted: async ({ id }) => { attemptId = id; },
        onCommit: async (tx) => {
          await tx.insert(auditLogs).values({ action: `graph-rollback-${mode}`, targetType: "graph" });
          throw new Error("PRIVATE_SOURCE SELECT token FROM private_records");
        }
      }), { code: "GRAPH_BUILD_FAILED" });
      assert.equal((await currentActive()).id, previous.id);
      assert.equal((await database.select().from(auditLogs).where(eq(auditLogs.action, `graph-rollback-${mode}`))).length, 0);
      const failed = await buildRow(attemptId);
      assert.equal(failed.status, "failed");
      assert.equal(failed.error, "GRAPH_BUILD_FAILED");
      assert.ok(!JSON.stringify(failed).includes("PRIVATE_SOURCE"));
      assert.equal((await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, failed.version))).length, 0);
    });
  }

  await t.test("onStarted failure marks the committed attempt failed", async () => {
    let id = 0;
    await assert.rejects(builds.buildGraph(undefined, { onStarted: async (attempt) => {
      id = attempt.id;
      throw new Error("private started body");
    } }), { code: "GRAPH_BUILD_FAILED" });
    assert.equal((await buildRow(id)).status, "failed");
    assert.equal((await buildRow(id)).error, "GRAPH_BUILD_FAILED");
  });

  for (const boundary of ["started", "full-commit", "noop-commit"] as const) {
    for (const [code, expected] of [
      ["FORBIDDEN", "GRAPH_BUILD_ACTOR_UNAVAILABLE"],
      ["TIMEOUT", "GRAPH_BUILD_EXECUTION_TIMEOUT"],
      ["CONFLICT", "GRAPH_BUILD_LEASE_LOST"]
    ] as const) {
      await t.test(`${boundary} preserves ${code} as ${expected} and rolls back callback writes`, async () => {
        const previous = await currentActive();
        const build = boundary === "noop-commit" ? builds.syncGraphIncrementally : builds.buildGraph;
        let attemptId = 0;
        const action = `callback-${boundary}-${code}`;
        const raw = new TRPCError({ code, message: "PRIVATE_CALLBACK_MESSAGE", cause: new Error("PRIVATE_SQL_CAUSE") });
        await assert.rejects(build(undefined, {
          onStarted: async ({ id }) => {
            attemptId = id;
            if (boundary === "started") throw raw;
          },
          onCommit: async (tx) => {
            await tx.insert(auditLogs).values({ action, targetType: "graph" });
            throw raw;
          }
        }), (error: unknown) => {
          assert.ok(error instanceof GraphBuildError);
          assert.equal(error.code, expected);
          assert.equal(error.cause, undefined);
          assert.equal(error.failureReport, undefined);
          assert.ok(!`${error.stack} ${JSON.stringify(error)}`.includes("PRIVATE_"));
          return true;
        });
        const failed = await buildRow(attemptId);
        assert.equal(failed.status, "failed");
        assert.equal(failed.error, expected);
        assert.equal((failed.stats as Record<string, unknown>).failureReport, undefined);
        assert.ok(!JSON.stringify(failed).includes("PRIVATE_"));
        assert.equal((await currentActive()).id, previous.id);
        assert.equal((await database.select().from(auditLogs).where(eq(auditLogs.action, action))).length, 0);
        assert.equal((await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, failed.version))).length, 0);
      });
    }
  }

  await t.test("a newly orphaned building row is failed immediately after acquiring the lock", async () => {
    const [orphan] = await database.insert(graphBuilds).values({ version: await nextVersion(), status: "building", stats: { diagnostic: "retained" } });
    await builds.syncGraphIncrementally();
    assert.equal((await buildRow(orphan.insertId)).status, "failed");
    assert.equal((await buildRow(orphan.insertId)).error, "GRAPH_BUILD_INTERRUPTED");
    assert.deepEqual((await buildRow(orphan.insertId)).stats, { diagnostic: "retained" });
  });

  await t.test("full and incremental entry points share a lock throughout collection and commit", async () => {
    let release!: () => void;
    let started!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const firstRun = builds.syncGraphIncrementally(undefined, { onStarted: async ({ id }) => {
      await database.update(graphBuilds).set({ startedAt: new Date(Date.now() - 31 * 60_000) }).where(eq(graphBuilds.id, id));
      started();
      await hold;
    } });
    try {
      await ready;
      await assert.rejects(builds.buildGraph(), { code: "GRAPH_BUILD_BUSY" });
    } finally { release(); }
    assert.equal((await firstRun).status, "noop");
  });

  await t.test("an attempt no longer building cannot activate", async () => {
    const previous = await currentActive();
    await assert.rejects(builds.buildGraph(undefined, { onStarted: async ({ id }) => {
      await database.update(graphBuilds).set({ status: "failed", error: "GRAPH_BUILD_INTERRUPTED" }).where(eq(graphBuilds.id, id));
    } }), { code: "GRAPH_BUILD_STALE" });
    assert.equal((await currentActive()).id, previous.id);
  });

  await t.test("base-active drift fences stale full and noop attempts", async () => {
    for (const build of [builds.buildGraph, builds.syncGraphIncrementally]) {
      const previous = await currentActive();
      try {
        await assert.rejects(build(undefined, { onStarted: async () => {
          await database.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.id, previous.id));
        } }), { code: "GRAPH_BUILD_STALE" });
        assert.equal(await currentActive(), undefined);
      } finally {
        await database.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.id, previous.id));
        builds.invalidateGraphVersionCache();
      }
    }
  });

  await t.test("lost named-lock ownership during onCommit rolls back the entire transaction", async () => {
    const previous = await currentActive();
    await assert.rejects(builds.buildGraph(undefined, { onCommit: async (tx) => {
      await tx.insert(auditLogs).values({ action: "graph-lock-loss", targetType: "graph" });
      await tx.execute(sql`SELECT RELEASE_LOCK(${graphBuildLockName(databaseName)})`);
    } }), { code: "GRAPH_BUILD_STALE" });
    assert.equal((await currentActive()).id, previous.id);
    assert.equal((await database.select().from(auditLogs).where(eq(auditLogs.action, "graph-lock-loss"))).length, 0);
    assert.equal((await builds.syncGraphIncrementally()).status, "noop");
  });

  await t.test("a disconnected old worker cannot overwrite a successor after it resumes", async () => {
    let release!: () => void;
    let started!: () => void;
    let oldAttempt = 0;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const oldRun = builds.buildGraph(undefined, { onStarted: async ({ id }) => {
      oldAttempt = id;
      started();
      await hold;
    } });
    const oldRejection = assert.rejects(oldRun, { code: "GRAPH_BUILD_FAILED" });
    let successor: GraphBuildResult;
    try {
      await ready;
      const [rows] = await root.query<mysql.RowDataPacket[]>("SELECT IS_USED_LOCK(?) AS owner", [graphBuildLockName(databaseName)]);
      const owner = Number(rows[0]?.owner);
      assert.ok(Number.isSafeInteger(owner) && owner > 0);
      await root.query(`KILL CONNECTION ${owner}`);
      successor = await builds.buildGraph();
      assert.equal((await buildRow(oldAttempt)).status, "failed");
      assert.equal((await buildRow(oldAttempt)).error, "GRAPH_BUILD_INTERRUPTED");
    } finally { release(); }
    await oldRejection;
    assert.equal((await currentActive()).version, successor!.version);
    assert.equal((await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, (await buildRow(oldAttempt)).version))).length, 0);
  });

  await t.test("community SQL failure cannot activate a partial graph or retain raw SQL errors", async () => {
    const previous = await currentActive();
    let id = 0;
    await root.query(`CREATE TRIGGER \`${databaseName}\`.fail_graph_community BEFORE INSERT ON \`${databaseName}\`.graph_communities FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'PRIVATE_COMMUNITY_SQL_BODY'`);
    try {
      await assert.rejects(builds.buildGraph(undefined, { onStarted: async (attempt) => { id = attempt.id; } }), { code: "GRAPH_BUILD_FAILED" });
      const failed = await buildRow(id);
      assert.equal(failed.status, "failed");
      assert.equal(failed.error, "GRAPH_BUILD_FAILED");
      assert.ok(!JSON.stringify(failed).includes("PRIVATE_COMMUNITY_SQL_BODY"));
      assert.equal((failed.stats as Record<string, unknown>).failureReport, undefined, "storage failures must not fabricate validation diagnostics");
      assert.equal((await currentActive()).id, previous.id);
      assert.equal((await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, failed.version))).length, 0);
      assert.equal((await database.select().from(graphEdges).where(eq(graphEdges.graphVersion, failed.version))).length, 0);
    } finally { await root.query(`DROP TRIGGER \`${databaseName}\`.fail_graph_community`); }
  });

  for (const mode of ["full", "incremental"] as const) {
    await t.test(`${mode} invalid snapshot persists safe failure diagnostics without replacing active data`, async () => {
      const previous = await currentActive();
      const build = mode === "full" ? builds.buildGraph : builds.syncGraphIncrementally;
      let attemptId = 0;
      let caughtReport: GraphValidationFailureReport | undefined;
      await database.update(resources).set({ title: " \t ", author: "PRIVATE_VALIDATION_SOURCE_BODY" }).where(eq(resources.id, 1));
      try {
        await assert.rejects(build(undefined, { onStarted: async ({ id }) => { attemptId = id; } }), (error: unknown) => {
          assert.ok(error instanceof GraphBuildError);
          assert.equal(error.code, "GRAPH_VALIDATION_FAILED");
          assert.equal(error.cause, undefined);
          caughtReport = error.failureReport;
          assert.ok(caughtReport);
          return true;
        });
        const failed = await buildRow(attemptId);
        const stored = (failed.stats as Record<string, unknown>).failureReport;
        const parsed = builds.parseGraphValidationFailureReport(stored);
        assert.ok(parsed);
        assert.deepEqual(stored, caughtReport);
        assert.deepEqual(parsed, caughtReport);
        assert.equal(parsed.schemaVersion, "graph-validation-failure-v1");
        assert.deepEqual(parsed.sourceCounts, { experts: 2, subject_databases: 2, resources: 2, events: 2, frontier_news: 3 });
        assert.equal(parsed.processedCount, 5);
        assert.equal(parsed.violationCount, 1);
        assert.equal(parsed.validation.valid, false);
        assert.deepEqual(parsed.validation.checks.find((check) => check.key === "node_labels"), { key: "node_labels", passed: false, count: 1 });
        assert.ok(!JSON.stringify(failed).includes("PRIVATE_"));
        assert.equal((await currentActive()).id, previous.id);
        diagnosedAttempts.set(attemptId, parsed);
      } finally { await database.update(resources).set({ title: "Published paper", author: "Author One" }).where(eq(resources.id, 1)); }
    });
  }

  await t.test("read-only repeatable-read collection cannot mix concurrent source revisions", async () => {
    const connection = await isolatedPool!.getConnection();
    const snapshotDatabase = drizzle(connection, { schema, mode: "default" });
    try {
      await snapshotDatabase.transaction(async (tx) => {
        await tx.select({ id: resources.id }).from(resources);
        await database.update(resources).set({ title: "Concurrent title" }).where(eq(resources.id, 1));
        await database.insert(resources).values({ id: 3, title: "Concurrent row", resourceType: "paper", subject: "Math", status: "published" });
        const collected = await builds.collectGraph(tx);
        assert.equal(collected.sourceCounts.resources, 2);
        assert.equal(collected.processedCount, 5);
        assert.equal(collected.nodes.find((node) => node.key === "resource:1")?.label, "Published paper");
        assert.ok(!collected.nodes.some((node) => node.key === "resource:3"));
        await assert.rejects(tx.update(resources).set({ title: "Must not write" }).where(eq(resources.id, 1)));
      }, { isolationLevel: "repeatable read", accessMode: "read only" });
    } finally {
      connection.release();
      await database.update(resources).set({ title: "Published paper" }).where(eq(resources.id, 1));
      await database.delete(resources).where(eq(resources.id, 3));
    }
  });

  await t.test("edits and removals are real logical deltas in both full and incremental reports", async () => {
    await database.update(resources).set({ title: "Updated paper" }).where(eq(resources.id, 1));
    const full = await builds.buildGraph();
    assert.deepEqual(full.updateReport.changes.nodes, { added: 0, updated: 1, deleted: 0 });
    assert.deepEqual(full.updateReport.changes.edges, { added: 0, updated: 0, deleted: 0 });
    await database.update(resources).set({ status: "draft" }).where(eq(resources.id, 1));
    const incremental = await builds.syncGraphIncrementally();
    assert.equal(incremental.status, "active");
    assert.equal(incremental.updateReport.sourceCounts.resources, 2);
    assert.equal(incremental.updateReport.processedCount, 4);
    assert.equal(incremental.updateReport.changes.nodes.deleted, 1);
    assert.equal(incremental.updateReport.changes.nodes.added, 0);
    assert.equal(incremental.updateReport.changes.edges.deleted, 2);
  });

  await t.test("successful retention cleanup preserves failed diagnostics and prior result ledgers", async () => {
    const [failed] = await database.insert(graphBuilds).values({ version: await nextVersion(), status: "failed", error: "GRAPH_BUILD_INTERRUPTED", stats: { diagnostic: "keep" } });
    const failedVersion = (await buildRow(failed.insertId)).version;
    await database.insert(graphNodes).values({ graphVersion: failedVersion, nodeType: "resource", entityId: "diagnostic", label: "Diagnostic" });
    const ledgers = await database.select().from(graphBuilds);
    await builds.buildGraph();
    await builds.buildGraph();
    const retained = await database.select().from(graphBuilds);
    for (const ledger of ledgers) assert.ok(retained.some((row) => row.id === ledger.id));
    for (const [id, report] of diagnosedAttempts) {
      assert.deepEqual((retained.find((row) => row.id === id)!.stats as Record<string, unknown>).failureReport, report);
    }
    assert.equal((await database.select().from(graphNodes).where(eq(graphNodes.graphVersion, failedVersion))).length, 1);
    assert.deepEqual((await buildRow(failed.insertId)).stats, { diagnostic: "keep" });
    const active = await currentActive();
    assert.ok((await database.select().from(graphCommunities).where(eq(graphCommunities.graphVersion, active.version))).length > 0);
    assert.equal((await database.select().from(graphEdges).where(and(eq(graphEdges.graphVersion, active.version), eq(graphEdges.directed, 1)))).length * 2, active.edgeCount);
  });
});
