import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { buildRuntimeExportOutput, compareResourceExportRows, runtimeExportRouter, RUNTIME_EXPORT_DICTIONARY, RUNTIME_EXPORT_MAX_PAGE_SIZE, assertSafeExportKeys } from "../src/api/runtime-export.ts";
import { parseCsv } from "../src/lib/csv-parser.ts";
import type { Context } from "../src/trpc.ts";
import { pool } from "../src/db/client.ts";
import type { ZodType } from "zod";

// Pure tests never acquire a database connection, including failure-audit writes.
beforeEach((t) => {
  assert.ok("mock" in t);
  for (const method of ["query", "execute", "getConnection"] as const) {
    t.mock.method(pool, method, () => { throw new Error("unexpected database connection"); });
  }
});

const admin: Context = { user: { id: 7, name: "导出管理员", role: "admin" }, authMethod: "local" };

test("SW25 runtime resource export accepts all four existing catalog types", () => {
  const schema = runtimeExportRouter._def.procedures.export._def.inputs[0] as ZodType;
  for (const resourceType of ["database", "journal", "repository", "platform"]) {
    assert.equal(schema.safeParse({ object: "resourceSearch", resourceType }).success, true, resourceType);
  }
});

test("SW-25 数据字典只列安全字段并覆盖四类交付对象", () => {
  assert.deepEqual(RUNTIME_EXPORT_DICTIONARY.map((item) => item.key), ["resourceSearch", "visibleGraph", "auditLog", "researchManuscript"]);
  const names = RUNTIME_EXPORT_DICTIONARY.flatMap((item) => item.fields.map((field) => field.name));
  assert.ok(names.includes("currentRevisionContentHash"));
  assert.ok(!names.some((name) => /^(?:password|token|secret|api.?key|prompt|answer|content|body|metadata|storage|embedding|reasoning|ipHash)$/i.test(name)));
  for (const item of RUNTIME_EXPORT_DICTIONARY) {
    assert.equal(item.coverage, "metadata_allowlist");
    assert.ok(item.sources.length > 0);
    assert.ok(item.fields.some((field) => field.name === "source"));
    assert.equal(item.fields.filter((field) => field.name === "exportedAt").length, 1);
    assert.deepEqual(item.fields.find((field) => field.name === "exportedAt"), {
      name: "exportedAt", type: "datetime", nullable: false, description: "本批次导出时间（ISO 8601 UTC），与外层 exportedAt 一致"
    });
  }
});

test("SW-25 导出信封带固定导出时间，单页超过上限会拒绝", () => {
  const output = buildRuntimeExportOutput({ object: "auditLog", format: "json", rows: [{ source: "audit_logs", recordId: 1 }], columns: ["source", "recordId"], truncated: false, exportedAt: "2026-09-15T06:00:00.000Z" });
  assert.equal(output.scope, "metadata_allowlist");
  assert.equal(output.exportedAt, "2026-09-15T06:00:00.000Z");
  assert.throws(() => buildRuntimeExportOutput({ object: "auditLog", format: "json", rows: Array.from({ length: RUNTIME_EXPORT_MAX_PAGE_SIZE + 1 }, () => ({ source: "audit_logs" })), columns: ["source"], truncated: true }), /exceeds maximum size/);
});

test("SW16 四类JSON与CSV文件内容均含来源和一致的批次导出时间", () => {
  const exportedAt = "2026-09-16T00:00:00.000Z";
  for (const object of RUNTIME_EXPORT_DICTIONARY) {
    const columns = object.fields.map((field) => field.name);
    const rows = [1, 2].map(() => Object.fromEntries(columns.map((column) => [column, column === "source" ? object.sources[0] : column === "exportedAt" ? "stale-row-time" : null])));
    for (const inputColumns of [columns, columns.filter((column) => column !== "exportedAt")]) {
      const input = { object: object.key, columns: inputColumns, rows, exportedAt, truncated: false };
      const json = buildRuntimeExportOutput({ ...input, format: "json" });
      const csv = buildRuntimeExportOutput({ ...input, format: "csv" });
      if (json.format !== "json" || csv.format !== "csv") throw new Error("Wrong format");
      const decoded = parseCsv(csv.csv);
      assert.deepEqual(json.columns, columns);
      assert.deepEqual(csv.columns, columns);
      assert.equal(decoded.length, rows.length);
      assert.equal(json.exportedAt, csv.exportedAt);
      for (const row of [...json.rows, ...decoded]) {
        assert.deepEqual(Object.keys(row), columns);
        assert.equal(row.source, object.sources[0]);
        assert.equal(row.exportedAt, exportedAt);
      }
      assert.equal(rows[0]!.exportedAt, "stale-row-time", "不得修改调用方的原始行");
      const empty = buildRuntimeExportOutput({ ...input, rows: [], format: "csv" });
      if (empty.format !== "csv") throw new Error("Expected CSV");
      assert.deepEqual(empty.columns, columns);
      assert.ok(empty.csv.includes("exportedAt"), "空文件仍应保留共同字段表头");
    }
  }
});

test("SW-25 资源合并排序在时间相同时仍按来源和编号确定", () => {
  const rows = [
    { publishedAt: "2026-09-15T00:00:00.000Z", sourceKind: "catalog" as const, id: 2 },
    { publishedAt: "2026-09-15T00:00:00.000Z", sourceKind: "resource" as const, id: 1 },
    { publishedAt: "2026-09-15T00:00:00.000Z", sourceKind: "resource" as const, id: 3 }
  ].sort(compareResourceExportRows);
  assert.deepEqual(rows.map((row) => `${row.sourceKind}:${row.id}`), ["resource:3", "resource:1", "catalog:2"]);
});

test("SW-25 安全 DTO 防线拒绝密钥、正文和存储字段", () => {
  assert.doesNotThrow(() => assertSafeExportKeys({ id: 1, title: "公开标题", requestId: "req-1" }));
  for (const key of ["apiKey", "passwordHash", "prompt", "answer", "content", "storageKey", "embedding"]) {
    assert.throws(() => assertSafeExportKeys({ [key]: "blocked" }), /forbidden field/);
  }
});

test("SW-25 procedure 在查询前拒绝匿名、普通用户和专家", async (t) => {
  const query = t.mock.method(pool, "query", () => { throw new Error("unexpected database connection"); });
  const connection = t.mock.method(pool, "getConnection", () => { throw new Error("unexpected database connection"); });
  for (const role of [null, "user", "expert"] as const) {
    const caller = runtimeExportRouter.createCaller(role === null ? { user: null, authMethod: null } : {
      user: { id: 8, name: "非管理员", role }, authMethod: "local"
    });
    await assert.rejects(caller.export({ object: "auditLog" }), { code: role === null ? "UNAUTHORIZED" : "FORBIDDEN" });
    await assert.rejects(caller.export({ object: "visibleGraph" }), { code: role === null ? "UNAUTHORIZED" : "FORBIDDEN" });
    await assert.rejects(caller.dataDictionary(), { code: role === null ? "UNAUTHORIZED" : "FORBIDDEN" });
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(connection.mock.callCount(), 0);
});

test("SW-25 图谱续页在数据库访问前要求绑定版本", async (t) => {
  const connection = t.mock.method(pool, "getConnection", () => { throw new Error("unexpected transaction"); });
  await assert.rejects(runtimeExportRouter.createCaller(admin).export({ object: "visibleGraph", page: 2 }), { code: "PRECONDITION_FAILED" });
  assert.equal(connection.mock.callCount(), 0);
});

test("SW-25 审计续页必须携带首页快照，不能读入本次导出的新增审计", async (t) => {
  const connection = t.mock.method(pool, "getConnection", () => { throw new Error("unexpected transaction"); });
  await assert.rejects(runtimeExportRouter.createCaller(admin).export({ object: "auditLog", page: 2 }), { code: "PRECONDITION_FAILED" });
  assert.equal(connection.mock.callCount(), 0);
});

test("SW-25 审计快照是可选信封字段，空快照0保留且不改变图谱DTO", () => {
  for (const format of ["json", "csv"] as const) {
    for (const auditSnapshotId of [0, 17]) {
      const result = buildRuntimeExportOutput({
        object: "auditLog", format, rows: [], columns: ["source", "recordId"], truncated: false,
        auditSnapshotId, pagination: { hasMore: false, nextPage: null }
      });
      assert.equal(result.auditSnapshotId, auditSnapshotId);
      assert.ok(!result.columns.includes("auditSnapshotId"));
      assert.equal(result.nextPage, null);
    }
    const graph = buildRuntimeExportOutput({ object: "visibleGraph", format, rows: [], columns: [], truncated: false, graphVersion: 7 });
    assert.equal(Object.hasOwn(graph, "auditSnapshotId"), false);
    assert.equal(graph.graphVersion, 7);
  }
});

test("SW-25 字典公开审计快照续页合同，同时保留图谱版本合同", async () => {
  const dictionary = await runtimeExportRouter.createCaller(admin).dataDictionary();
  assert.deepEqual(dictionary.auditPagination, {
    continuation: ["auditSnapshotId", "pageSize", "from", "to", "keyword"],
    termination: "hasMore=false; nextPage=null", missingSnapshot: "PRECONDITION_FAILED"
  });
  assert.deepEqual(dictionary.graphPagination, {
    order: "nodes_then_edges", continuation: ["graphVersion", "pageSize"],
    termination: "hasMore=false; nextPage=null", versionMismatch: "CONFLICT"
  });
});

test("SW-25 图谱分页信封保留原字段，JSON/CSV都明确给出续页与终止", () => {
  for (const format of ["json", "csv"] as const) {
    for (const hasMore of [true, false]) {
      const output = buildRuntimeExportOutput({
        object: "visibleGraph", format, graphVersion: 7,
        rows: [{ source: "graph_edges", recordType: "edge", sourceNodeKey: "resource:1", targetNodeKey: "expert:1" }],
        columns: ["source", "recordType", "sourceNodeKey", "targetNodeKey"],
        truncated: hasMore, exportedAt: "2026-09-16T00:00:00.000Z",
        pagination: { hasMore, nextPage: hasMore ? 3 : null }
      });
      assert.equal(output.hasMore, hasMore);
      assert.equal(output.nextPage, hasMore ? 3 : null);
      assert.equal(output.truncated, hasMore);
      assert.equal(output.graphVersion, 7);
      assert.equal(output.schemaVersion, "runtime-export-v1");
      assert.equal(output.scope, "metadata_allowlist");
      assert.equal(output.rowCount, 1);
      assert.equal(output.exportedAt, "2026-09-16T00:00:00.000Z");
    }
  }
});

test("SW-25 输入校验拒绝反向时间、年份和注入字段", async () => {
  const caller = runtimeExportRouter.createCaller(admin);
  for (const input of [
    { object: "auditLog", from: "2026-09-15T00:00:00+08:00", to: "2026-09-14T00:00:00+08:00" },
    { object: "resourceSearch", fromYear: 2026, toYear: 2025 },
    { object: "auditLog", includeSensitive: true },
    { object: "auditLog", pageSize: RUNTIME_EXPORT_MAX_PAGE_SIZE + 1 },
    { object: "auditLog", page: 10_001 },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "3", null].map((auditSnapshotId) => ({ object: "auditLog", auditSnapshotId }))
  ]) {
    await assert.rejects(caller.export(input as never), { code: "BAD_REQUEST" });
  }
});
