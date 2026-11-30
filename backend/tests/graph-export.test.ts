import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { db, pool } from "../src/db/client.ts";
import { graphRouter } from "../src/api/graph.ts";
import { graphExportDeclarationSchema, assertGraphExportVersion } from "../src/lib/graph-export-policy.ts";
import { buildGraphRagContext } from "../src/lib/graph-rag.ts";
import { graphBuilds, graphNodes } from "../src/db/schema.ts";

const declaration = { kind: "visible-subgraph" as const, format: "json" as const, graphVersion: 7,
  nodeCount: 2, edgeCount: 1, evidenceCount: 0, sha256: "a".repeat(64), digestUnavailable: false };
const build = { version: 7, status: "active", nodeCount: 10, edgeCount: 20 };

beforeEach((t) => {
  for (const method of ["query", "execute", "getConnection"] as const) {
    t.mock.method(pool, method, () => { throw new Error("Network disabled in pure graph export tests"); });
  }
});

test("graph export declarations reject arbitrary content, events, identities and invalid count/format combinations", () => {
  for (const field of ["title", "body", "content", "query", "actorId", "action", "outcome", "reason", "summary"]) {
    assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, [field]: "PRIVATE" }).success, false);
  }
  for (const patch of [{ format: "csv" }, { sha256: "PRIVATE" }, { graphVersion: 0 }, { nodeCount: -1 },
    { nodeCount: 0 }, { nodeCount: 10_001 }, { edgeCount: 100_001 }, { evidenceCount: 1 },
    { kind: "visible-relations", format: "csv", nodeCount: 0, edgeCount: 0 },
    { kind: "search-evidence", nodeCount: 0, edgeCount: 0, evidenceCount: 17 }]) {
    assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, ...patch }).success, false, JSON.stringify(patch));
  }
});

test("graph export version gate rejects missing, retired, building and impossible declared ranges", () => {
  assert.doesNotThrow(() => assertGraphExportVersion(declaration, build));
  for (const candidate of [undefined, { ...build, version: 8 }, { ...build, status: "retired" }, { ...build, status: "building" }]) {
    assert.throws(() => assertGraphExportVersion(declaration, candidate), { code: "CONFLICT" });
  }
  assert.throws(() => assertGraphExportVersion({ ...declaration, nodeCount: 11 }, build), { code: "BAD_REQUEST" });
});

test("graph export accepts honest missing HTTP digests and binds the evidence limit to the actual context builder", () => {
  assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, sha256: null, digestUnavailable: true }).success, true);
  assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, sha256: null }).success, false);
  assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, digestUnavailable: true }).success, false);
  const context = buildGraphRagContext({ mode: "local", graphVersion: 7, maxChars: 12_000,
    evidence: Array.from({ length: 20 }, () => ({ kind: "node", title: "t", text: "x", sourceKeys: ["resource:1"], confidence: 1 })) });
  const actualLimit = context.split("\n").filter((line) => /^\[G\d+\]/.test(line)).length;
  assert.equal(actualLimit, 16);
  assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, kind: "search-evidence", nodeCount: 0, edgeCount: 0, evidenceCount: actualLimit }).success, true);
  assert.equal(graphExportDeclarationSchema.safeParse({ ...declaration, kind: "search-evidence", nodeCount: 0, edgeCount: 0, evidenceCount: actualLimit + 1 }).success, false);
});

test("all four graph exports remain public and record server identity with explicit client-declaration semantics", async (t) => {
  const records: Record<string, unknown>[] = [];
  const locks: string[] = [];
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ for: (lock: string) => { locks.push(lock); return { limit: async () => [build] }; } }) }) }),
    insert: () => ({ values: async (record: Record<string, unknown>) => { records.push(record); } })
  };
  t.mock.method(db, "transaction", async (fn: (value: typeof tx) => unknown) => fn(tx));
  for (const role of [null, "user", "expert", "admin"] as const) {
    const caller = graphRouter.createCaller({ user: role ? { id: 42, name: "fixture", role } : null, authMethod: role ? "local" : null });
    for (const input of [declaration,
      { ...declaration, kind: "visible-relations", format: "csv", nodeCount: 0 },
      ...["json", "csv"].map((format) => ({ ...declaration, kind: "search-evidence", format, nodeCount: 0, edgeCount: 0, evidenceCount: 1 }))]) {
      const result = await caller.declareExport(input as typeof declaration);
      assert.deepEqual(result, { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 7 });
      const record = records.at(-1)!;
      assert.equal(record.action, "graph.export.client_declared");
      assert.equal(record.actorRole, role ?? "anonymous");
      assert.equal(record.actorId, role ? 42 : null);
      assert.deepEqual(record.afterValue, { ...input, semantics: "client_export_intent", verification: "version_and_count_bounds_only" });
    }
  }
  assert.equal(records.length, 16);
  assert.ok(locks.every((lock) => lock === "share"));
});

test("failed version checks and audit writes cannot acknowledge an export; failure audit contains only controlled metadata", async (t) => {
  const records: Record<string, unknown>[] = [];
  t.mock.method(db, "insert", () => ({ values: async (record: Record<string, unknown>) => { records.push(record); } }));
  const caller = graphRouter.createCaller({ user: null, authMethod: null });
  t.mock.method(db, "transaction", async () => { throw new Error("PRIVATE_DATABASE_ERROR"); });
  await assert.rejects(caller.declareExport(declaration), { code: "INTERNAL_SERVER_ERROR" });
  assert.equal(records.at(-1)?.outcome, "failure");
  assert.equal(records.at(-1)?.reason, "INTERNAL_SERVER_ERROR");
  assert.equal(JSON.stringify(records).includes("PRIVATE_DATABASE_ERROR"), false);
  const calls = records.length;
  await assert.rejects(caller.declareExport({ ...declaration, content: "PRIVATE" } as never), { code: "BAD_REQUEST" });
  assert.equal(records.length, calls);
});

test("caller rejects retired versions before audit insertion and does not acknowledge failed inserts", async (t) => {
  const failures: Record<string, unknown>[] = [];
  let currentBuild = build;
  let inserts = 0;
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ for: () => ({ limit: async () => [currentBuild] }) }) }) }),
    insert: () => ({ values: async () => { inserts++; throw new Error("PRIVATE_INSERT_ERROR"); } })
  };
  t.mock.method(db, "transaction", async (fn: (value: typeof tx) => unknown) => fn(tx));
  t.mock.method(db, "insert", () => ({ values: async (record: Record<string, unknown>) => { failures.push(record); } }));
  const caller = graphRouter.createCaller({ user: null, authMethod: null });
  currentBuild = { ...build, status: "retired" };
  await assert.rejects(caller.declareExport(declaration), { code: "CONFLICT" });
  assert.equal(inserts, 0);
  assert.equal(failures.at(-1)?.reason, "CONFLICT");
  currentBuild = build;
  await assert.rejects(caller.declareExport({ ...declaration, sha256: null, digestUnavailable: true }), { code: "INTERNAL_SERVER_ERROR" });
  assert.equal(inserts, 1);
  assert.deepEqual(failures.at(-1)?.afterValue, { ...declaration, sha256: null, digestUnavailable: true,
    semantics: "client_export_intent", verification: "version_and_count_bounds_only" });
  assert.equal(JSON.stringify(failures).includes("PRIVATE_INSERT_ERROR"), false);
});

test("expansion rejects mismatched or ambiguous active versions before reading nodes", async (t) => {
  let active = [{ version: 8 }];
  const tx = { select: () => ({ from: (table: unknown) => {
    assert.equal(table, graphBuilds);
    return { where: () => ({ limit: async (limit: number) => { assert.equal(limit, 2); return active; } }) };
  } }) };
  t.mock.method(db, "transaction", async (fn: (value: typeof tx) => unknown, config: unknown) => {
    assert.deepEqual(config, { isolationLevel: "repeatable read", accessMode: "read only" });
    return fn(tx);
  });
  const caller = graphRouter.createCaller({ user: null, authMethod: null });
  const input = { graphVersion: 7, parentType: "subject" as const, parentId: "fixture", nodeType: "expert" as const };
  await assert.rejects(caller.expandCluster(input), { code: "CONFLICT" });
  active = [{ version: 7 }, { version: 8 }];
  await assert.rejects(caller.expandCluster(input), { code: "CONFLICT" });
  active = [];
  await assert.rejects(caller.expandCluster(input), { code: "CONFLICT" });
  assert.deepEqual(await caller.expandCluster({ ...input, graphVersion: undefined }), { version: null, nodes: [], edges: [], remaining: 0 });
});

test("empty expansion retains the actual snapshot version when the parent is absent", async (t) => {
  const tables: unknown[] = [];
  const tx = { select: () => ({ from: (table: unknown) => {
    tables.push(table);
    return { where: () => ({ limit: async () => table === graphBuilds ? [{ version: 7 }] : [] }) };
  } }) };
  t.mock.method(db, "transaction", async (fn: (value: typeof tx) => unknown) => fn(tx));
  const caller = graphRouter.createCaller({ user: null, authMethod: null });
  assert.deepEqual(await caller.expandCluster({ graphVersion: 7, parentType: "subject", parentId: "missing", nodeType: "expert" }),
    { version: 7, nodes: [], edges: [], remaining: 0 });
  assert.deepEqual(tables, [graphBuilds, graphNodes]);
});
