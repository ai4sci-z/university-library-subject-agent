import assert from "node:assert/strict";
import { test } from "node:test";
import { TRPCError } from "@trpc/server";
import {
  createGraphUpdateReport, GraphBuildError, graphBuildLockName, parseGraphValidationFailureReport,
  runGraphBuildCallback, safeGraphBuildError, validateGraphSnapshot, withGraphBuildLock,
  type GraphSnapshot, type GraphValidationFailureReport
} from "../src/lib/graph-incremental.ts";

const snapshot: GraphSnapshot = {
  nodes: [
    { key: "resource:1", label: "Resource", subject: "Math", summary: null, weight: 2, year: 2026, degree: 1, weightedDegree: 1, meta: {} },
    { key: "subject:Math", label: "Math", subject: "Math", summary: null, weight: 100, year: null, degree: 1, weightedDegree: 1, meta: {} }
  ],
  edges: [{ key: "resource:1→subject:Math:belongs_to", srcKey: "resource:1", dstKey: "subject:Math", edgeType: "belongs_to",
    weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: "resources.1.subject", evidenceText: null }]
};
const sources = { resources: 3, experts: 0, subject_databases: 0, events: 0, frontier_news: 0 };

test("report counts eligible source rows separately from derived nodes and forward relationships", () => {
  const report = createGraphUpdateReport({ nodes: [], edges: [] }, snapshot, sources, 1);
  assert.equal(report.schemaVersion, "graph-update-v1");
  assert.deepEqual(report.sourceCounts, sources);
  assert.equal(report.processedCount, 1);
  assert.equal(report.failedCount, 0);
  assert.deepEqual(report.changes, { nodes: { added: 2, updated: 0, deleted: 0 }, edges: { added: 1, updated: 0, deleted: 0 }, changed: true });
  assert.equal(report.validation.valid, true);
  assert.ok(report.validation.checks.every((check) => check.passed && check.count === 0));
});

test("identical full rebuild reports zero additions even though it rewrites all storage rows", () => {
  const report = createGraphUpdateReport(snapshot, structuredClone(snapshot), sources, 1);
  assert.equal(report.changes.changed, false);
  assert.equal(report.changes.nodes.added, 0);
  assert.equal(report.changes.edges.added, 0);
});

test("report records actual edits and deletions and contains no source text", () => {
  const after = structuredClone(snapshot);
  after.nodes[0]!.summary = "PRIVATE_SOURCE_SQL_PASSWORD";
  after.edges = [];
  const report = createGraphUpdateReport(snapshot, after, sources, 1);
  assert.deepEqual(report.changes, { nodes: { added: 0, updated: 1, deleted: 0 }, edges: { added: 0, updated: 0, deleted: 1 }, changed: true });
  assert.ok(!JSON.stringify(report).includes("PRIVATE_SOURCE"));
});

for (const [label, mutate, key] of [
  ["duplicate nodes", (s: GraphSnapshot) => s.nodes.push({ ...s.nodes[0]! }), "unique_nodes"],
  ["duplicate relationships", (s: GraphSnapshot) => s.edges.push({ ...s.edges[0]! }), "unique_relationships"],
  ["missing endpoint", (s: GraphSnapshot) => { s.edges[0]!.dstKey = "missing"; }, "relationship_endpoints"],
  ["self relationship", (s: GraphSnapshot) => { s.edges[0]!.dstKey = s.edges[0]!.srcKey; }, "relationship_endpoints"],
  ["blank label", (s: GraphSnapshot) => { s.nodes[0]!.label = " \t\n"; }, "node_labels"],
  ["blank relationship type", (s: GraphSnapshot) => { s.edges[0]!.edgeType = " "; }, "relationship_labels"],
  ["infinite node weight", (s: GraphSnapshot) => { s.nodes[0]!.weight = Infinity; }, "finite_node_values"],
  ["invalid year", (s: GraphSnapshot) => { s.nodes[0]!.year = NaN; }, "finite_node_values"],
  ["infinite degree", (s: GraphSnapshot) => { s.nodes[0]!.weightedDegree = Infinity; }, "finite_node_values"],
  ["invalid edge weight", (s: GraphSnapshot) => { s.edges[0]!.weight = NaN; }, "finite_relationship_values"],
  ["invalid confidence", (s: GraphSnapshot) => { s.edges[0]!.confidence = "private SQL"; }, "finite_relationship_values"],
  ["out of range confidence", (s: GraphSnapshot) => { s.edges[0]!.confidence = "1.01"; }, "finite_relationship_values"]
] as const) {
  test(`invalid snapshot rejects the entire report: ${label}`, () => {
    const invalid = structuredClone(snapshot);
    mutate(invalid);
    const validation = validateGraphSnapshot(invalid);
    assert.equal(validation.valid, false);
    assert.deepEqual(validation.checks.find((check) => check.key === key), { key, passed: false, count: 1 });
    assert.throws(() => createGraphUpdateReport(snapshot, invalid, sources, 1), (error: unknown) => {
      assert.ok(error instanceof GraphBuildError);
      assert.equal(error.code, "GRAPH_VALIDATION_FAILED");
      assert.deepEqual(error.failureReport?.sourceCounts, sources);
      assert.equal(error.failureReport?.processedCount, 1);
      assert.equal(error.failureReport?.violationCount, 1);
      assert.deepEqual(error.failureReport?.validation, validation);
      return true;
    });
  });
}

test("source and processed counts reject negative, nonfinite, fractional and impossible totals", () => {
  for (const count of [-1, NaN, Infinity, 1.5, 4]) {
    assert.throws(() => createGraphUpdateReport(snapshot, snapshot, sources, count), (error: unknown) => {
      assert.ok(error instanceof GraphBuildError);
      assert.equal(error.code, "GRAPH_VALIDATION_FAILED");
      assert.equal(error.failureReport, undefined, "unverifiable counts must not produce a diagnostic report");
      return true;
    });
  }
  assert.throws(() => createGraphUpdateReport(snapshot, snapshot, { resources: -1 }, 0), { code: "GRAPH_VALIDATION_FAILED" });
});

test("safe errors whitelist codes and never propagate SQL, source text, or altered messages", () => {
  for (const raw of [new Error("SELECT private_body FROM resources WHERE token = 'secret'"), "private text", { code: "GRAPH_BUILD_BUSY", message: "private" }]) {
    const safe = safeGraphBuildError(raw);
    assert.equal(safe.code, "GRAPH_BUILD_FAILED");
    assert.ok(!String(safe).includes("private"));
    assert.equal(safe.cause, undefined);
  }
  const tampered = new GraphBuildError("GRAPH_BUILD_BUSY");
  tampered.message = "private SQL";
  assert.equal(safeGraphBuildError(tampered).code, "GRAPH_BUILD_BUSY");
  assert.ok(!safeGraphBuildError(tampered).message.includes("private"));
});

for (const [code, expected] of [
  ["FORBIDDEN", "GRAPH_BUILD_ACTOR_UNAVAILABLE"],
  ["TIMEOUT", "GRAPH_BUILD_EXECUTION_TIMEOUT"],
  ["CONFLICT", "GRAPH_BUILD_LEASE_LOST"]
] as const) {
  test(`callback ${code} survives outer sanitization as ${expected} without its cause`, async () => {
    const raw = new TRPCError({ code, message: "PRIVATE_CALLBACK_BODY", cause: new Error("PRIVATE_SQL_CAUSE") });
    await assert.rejects(runGraphBuildCallback(async () => { throw raw; }), (error: unknown) => {
      const safe = safeGraphBuildError(safeGraphBuildError(error));
      assert.equal(safe.code, expected);
      assert.equal(safe.cause, undefined);
      assert.equal(safe.failureReport, undefined);
      assert.ok(!`${safe.stack} ${JSON.stringify(safe)}`.includes("PRIVATE_"));
      return true;
    });
    assert.equal(safeGraphBuildError(raw).code, "GRAPH_BUILD_FAILED", "TRPC mappings apply only inside callbacks");
  });
}

test("callback boundary rejects forged business codes and unsupported TRPC errors", async () => {
  for (const raw of [
    { code: "FORBIDDEN", message: "PRIVATE_CALLBACK_BODY" },
    new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "PRIVATE_CALLBACK_BODY" }),
    new Error("PRIVATE_SQL_BODY")
  ]) {
    await assert.rejects(runGraphBuildCallback(async () => { throw raw; }), { code: "GRAPH_BUILD_FAILED" });
  }
});

function failureFixture(): GraphValidationFailureReport {
  const invalid = structuredClone(snapshot);
  invalid.nodes.forEach((node) => { node.label = " "; node.summary = "PRIVATE_SOURCE_BODY"; });
  invalid.nodes[0]!.weight = NaN;
  try { createGraphUpdateReport(snapshot, invalid, sources, 1); }
  catch (error) {
    assert.ok(error instanceof GraphBuildError);
    assert.ok(error.failureReport);
    return error.failureReport;
  }
  throw new Error("Expected validation failure");
}

test("failure diagnostics retain check counts through sanitization without pretending to count source rows", () => {
  const report = failureFixture();
  assert.equal(report.schemaVersion, "graph-validation-failure-v1");
  assert.equal(report.violationCount, 2);
  assert.equal(report.validation.checks.find((check) => check.key === "node_labels")?.count, 2);
  assert.equal(report.validation.checks.find((check) => check.key === "finite_node_values")?.count, 1);
  assert.equal(report.processedCount, 1);
  const safe = safeGraphBuildError(safeGraphBuildError(new GraphBuildError("GRAPH_VALIDATION_FAILED", report)));
  assert.deepEqual(safe.failureReport, report);
  assert.notEqual(safe.failureReport, report);
  assert.ok(!JSON.stringify(safe).includes("PRIVATE_"));
  assert.equal(safe.cause, undefined);
});

test("failure parser rebuilds a whitelist DTO and strips source text and unknown source keys at every level", () => {
  const report = failureFixture();
  const untrusted = {
    ...report, body: "PRIVATE_ROOT", cause: { sql: "PRIVATE_SQL" },
    sourceCounts: { ...report.sourceCounts, PRIVATE_TABLE: 900, raw: "PRIVATE_SOURCE" },
    validation: { ...report.validation, body: "PRIVATE_VALIDATION",
      checks: report.validation.checks.map((check) => ({ ...check, evidence: "PRIVATE_EVIDENCE" })) }
  };
  const parsed = parseGraphValidationFailureReport(JSON.parse(JSON.stringify(untrusted)));
  assert.deepEqual(parsed, report);
  assert.ok(!JSON.stringify(parsed).includes("PRIVATE_"));
  const tampered = new GraphBuildError("GRAPH_VALIDATION_FAILED");
  Object.assign(tampered, { message: "PRIVATE_MESSAGE", cause: "PRIVATE_CAUSE", failureReport: untrusted });
  assert.deepEqual(safeGraphBuildError(tampered).failureReport, report);
  assert.equal(safeGraphBuildError(tampered).cause, undefined);
  assert.equal(new GraphBuildError("GRAPH_BUILD_FAILED", untrusted).failureReport, undefined);
});

test("failure parser permits an explicitly unknown processed count", () => {
  const report = { ...failureFixture(), processedCount: null };
  assert.deepEqual(parseGraphValidationFailureReport(report), report);
  assert.deepEqual(safeGraphBuildError(new GraphBuildError("GRAPH_VALIDATION_FAILED", report)).failureReport, report);
});

test("failure parser rejects invalid, incomplete and internally contradictory diagnostics", () => {
  const report = failureFixture();
  for (const invalid of [
    null, {}, "PRIVATE_BODY", { ...report, schemaVersion: "unknown" },
    { ...report, processedCount: -1 }, { ...report, processedCount: 4 },
    { ...report, processedCount: NaN }, { ...report, processedCount: 0.5 },
    { ...report, violationCount: 3 }, { ...report, sourceCounts: { resources: 3 } },
    { ...report, sourceCounts: { ...report.sourceCounts, resources: Infinity } },
    { ...report, validation: { ...report.validation, valid: true } },
    { ...report, validation: { ...report.validation, checks: report.validation.checks.slice(1) } },
    { ...report, validation: { ...report.validation, checks: report.validation.checks.map((check) => ({ ...check, key: "PRIVATE_UNKNOWN" })) } },
    { ...report, validation: { ...report.validation, checks: report.validation.checks.map((check) => ({ ...check, passed: true })) } },
    { ...report, validation: { ...report.validation, checks: report.validation.checks.map((check) => ({ ...check, count: -1 })) } }
  ]) {
    assert.equal(parseGraphValidationFailureReport(invalid), null);
    assert.equal(safeGraphBuildError(new GraphBuildError("GRAPH_VALIDATION_FAILED", invalid)).failureReport, undefined);
  }
});

function lockConnection(options: { acquire?: number | null; release?: number | null; acquisitionThrows?: boolean; releaseThrows?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    async query(statement: string) {
      calls.push(statement);
      if (statement.includes("DATABASE()")) return [[{ database_name: "unit_test" }], []];
      if (statement.includes("GET_LOCK")) {
        if (options.acquisitionThrows) throw new Error("lost acknowledgement");
        return [[{ acquired: options.acquire === undefined ? 1 : options.acquire }], []];
      }
      if (options.releaseThrows) throw new Error("lost acknowledgement");
      return [[{ released: options.release === undefined ? 1 : options.release }], []];
    },
    release() { calls.push("pool.release"); },
    destroy() { calls.push("connection.destroy"); }
  };
}

test("build lock covers awaited work and is scoped to the selected database", async () => {
  const connection = lockConnection();
  const value = await withGraphBuildLock(connection, async (name) => {
    assert.equal(name, graphBuildLockName("unit_test"));
    assert.notEqual(name, graphBuildLockName("another_test"));
    assert.ok(name.length <= 64);
    await Promise.resolve();
    assert.ok(!connection.calls.some((call) => call.includes("RELEASE_LOCK")));
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(connection.calls.at(-1), "pool.release");
});

test("busy builds do not run or release another owner's lock", async () => {
  const connection = lockConnection({ acquire: 0 });
  await assert.rejects(withGraphBuildLock(connection, async () => assert.fail("must not run")), { code: "GRAPH_BUILD_BUSY" });
  assert.ok(!connection.calls.some((call) => call.includes("RELEASE_LOCK")));
  assert.equal(connection.calls.at(-1), "pool.release");
});

test("uncertain lock release always destroys the connection instead of pooling it", async () => {
  for (const options of [{ release: 0 }, { release: null }, { releaseThrows: true }]) {
    const connection = lockConnection(options);
    assert.equal(await withGraphBuildLock(connection, async () => "committed"), "committed");
    assert.equal(connection.calls.at(-1), "connection.destroy");
    assert.ok(!connection.calls.includes("pool.release"));
  }
});

test("uncertain acquisition destroys the connection", async () => {
  for (const options of [{ acquire: null }, { acquisitionThrows: true }]) {
    const connection = lockConnection(options);
    await assert.rejects(withGraphBuildLock(connection, async () => assert.fail("must not run")));
    assert.equal(connection.calls.at(-1), "connection.destroy");
  }
});

test("failing build work releases its confirmed lock and preserves its error", async () => {
  const connection = lockConnection();
  await assert.rejects(withGraphBuildLock(connection, async () => { throw new GraphBuildError("GRAPH_BUILD_STALE"); }), { code: "GRAPH_BUILD_STALE" });
  assert.equal(connection.calls.at(-1), "pool.release");
});
