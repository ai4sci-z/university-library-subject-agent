import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("runtime-export pagination integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}

test("SW25 runtime export分页、审计快照和脱敏使用真实MySQL", { skip: !enabled }, async (t) => {
  const [{ pool }, schema, runtime, { parseCsv }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"),
    import("../src/api/runtime-export.ts"), import("../src/lib/csv-parser.ts")
  ]);
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  const databaseName = `runtime_pages_${randomUUID().replaceAll("-", "")}`;
  let isolatedPool: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await isolatedPool?.end();
      await root.query(`drop database if exists \`${databaseName}\``);
    } finally {
      await root.end();
      await pool.end();
    }
  });
  await root.query(`create database \`${databaseName}\``);
  for (const table of ["audit_logs", "resources", "subject_databases", "experts", "research_manuscripts", "manuscript_revisions"]) {
    await root.query(`create table \`${databaseName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  isolatedPool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: databaseName, timezone: "Z" });
  const isolated = drizzle(isolatedPool, { schema, mode: "default" });
  // Substitute only the connection transport. Production SQL, transactions and audit inserts remain real.
  t.mock.method(pool, "query", isolatedPool.query.bind(isolatedPool));
  t.mock.method(pool, "execute", isolatedPool.execute.bind(isolatedPool));
  t.mock.method(pool, "getConnection", isolatedPool.getConnection.bind(isolatedPool));
  const { auditLogs, resources, subjectDatabases, researchManuscripts, manuscriptRevisions } = schema;
  const requestId = `runtime-pages-${randomUUID()}`;
  const caller = runtime.runtimeExportRouter.createCaller({ user: { id: 7, name: "export-test-admin", role: "admin" }, authMethod: "local", requestId });
  const withoutTime = (rows: readonly Record<string, unknown>[]) => rows.map(({ exportedAt, ...row }) => row);
  const decode = (result: Awaited<ReturnType<typeof caller.export>>) => result.format === "json" ? result.rows : parseCsv(result.csv);

  await t.test("审计无过滤分页包含存量runtime.export，新增和回填日志不使续页重复或无限延伸", async () => {
    for (const format of ["json", "csv"] as const) {
      for (const pageSize of [1, 2, 3, 1000]) {
        await isolated.delete(auditLogs);
        await isolated.insert(auditLogs).values(Array.from({ length: 6 }, (_, index) => ({
          action: index % 2 ? "runtime.export" : "resource.create", targetType: "fixture",
          createdAt: new Date(index % 3 ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z"),
          afterValue: { content: "PRIVATE_AUDIT_CONTENT" }, reason: "PRIVATE_AUDIT_REASON"
        })));
        const expected = await isolated.select({ id: auditLogs.id }).from(auditLogs).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));
        const ids: number[] = [];
        let auditSnapshotId: number | undefined;
        let page: number | null = 1;
        while (page !== null) {
          assert.ok(page <= Math.ceil(expected.length / pageSize), "必须在存量末页终止，不得多读空页");
          const result = await caller.export({ object: "auditLog", format, pageSize, page, auditSnapshotId });
          auditSnapshotId ??= result.auditSnapshotId;
          assert.equal(result.auditSnapshotId, Math.max(...expected.map((row) => row.id)));
          const rows = decode(result);
          ids.push(...rows.map((row) => Number(row.recordId)));
          assert.equal(result.hasMore, ids.length < expected.length);
          assert.equal(result.truncated, result.hasMore);
          assert.equal(result.nextPage, result.hasMore ? page + 1 : null);
          assert.ok(rows.every((row) => row.exportedAt === result.exportedAt));
          assert.equal(JSON.stringify(rows).includes("PRIVATE_AUDIT"), false);
          await isolated.insert(auditLogs).values({ action: "backdated.insert", targetType: "fixture", createdAt: new Date("2025-01-01T00:00:00Z") });
          const repeated = await caller.export({ object: "auditLog", format, pageSize, page, auditSnapshotId });
          assert.deepEqual(withoutTime(decode(repeated)), withoutTime(rows), "导出写入审计后同页仍稳定");
          page = result.nextPage!;
        }
        assert.deepEqual(ids, expected.map((row) => row.id));
        assert.equal(new Set(ids).size, expected.length);
        const exhausted = await caller.export({ object: "auditLog", format, pageSize, page: Math.ceil(expected.length / pageSize) + 1, auditSnapshotId });
        assert.equal(exhausted.rowCount, 0);
        assert.equal(exhausted.hasMore, false);
        assert.equal(exhausted.nextPage, null);
      }
    }
  });

  await t.test("空审计首页固定0快照，新增导出审计不能污染JSON/CSV重读", async () => {
    await isolated.delete(auditLogs);
    const first = await caller.export({ object: "auditLog", pageSize: 1 });
    assert.equal(first.auditSnapshotId, 0);
    assert.equal(first.rowCount, 0);
    assert.equal(first.hasMore, false);
    for (const format of ["json", "csv"] as const) {
      for (const page of [1, 2]) {
        const result = await caller.export({ object: "auditLog", format, pageSize: 1, page, auditSnapshotId: 0 });
        assert.equal(result.rowCount, 0);
        assert.equal(result.truncated, false);
        assert.equal(result.nextPage, null);
      }
    }
    await assert.rejects(caller.export({ object: "auditLog", page: 2 }), { code: "PRECONDITION_FAILED" });
    await assert.rejects(caller.export({ object: "auditLog", auditSnapshotId: 2_147_483_647 }), { code: "PRECONDITION_FAILED" });
  });

  await t.test("审计快照保留日期及action过滤，排除上界后新增匹配项", async () => {
    await isolated.delete(auditLogs);
    await isolated.insert(auditLogs).values([
      { action: "fixture.match", targetType: "fixture", createdAt: new Date("2026-01-01T00:00:00Z") },
      { action: "fixture.match", targetType: "fixture", createdAt: new Date("2026-01-02T00:00:00Z") },
      { action: "fixture.match", targetType: "fixture", createdAt: new Date("2026-01-03T00:00:00Z") },
      { action: "fixture.other", targetType: "fixture", createdAt: new Date("2026-01-02T00:00:00Z") }
    ]);
    const input = { object: "auditLog" as const, keyword: "fixture.match", from: "2026-01-01T00:00:00Z", to: "2026-01-03T00:00:00Z", pageSize: 1 };
    const first = await caller.export(input);
    await isolated.insert(auditLogs).values({ action: "fixture.match", targetType: "fixture", createdAt: new Date("2026-01-02T00:00:00Z") });
    const last = await caller.export({ ...input, page: 2, auditSnapshotId: first.auditSnapshotId });
    assert.equal(first.hasMore, true);
    assert.equal(last.rowCount, 1);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextPage, null);
    assert.notEqual(decode(first)[0]!.recordId, decode(last)[0]!.recordId);
  });

  await t.test("审计恰好最大页数可到终页，超出最大页数拒绝且旧快照仍可读", async () => {
    await isolated.delete(auditLogs);
    for (let index = 0; index < runtime.RUNTIME_EXPORT_MAX_PAGE; index += 500) {
      await isolated.insert(auditLogs).values(Array.from({ length: 500 }, () => ({ action: "fixture.pagecap", targetType: "fixture" })));
    }
    const input = { object: "auditLog" as const, keyword: "fixture.pagecap", pageSize: 1 };
    const first = await caller.export(input);
    assert.equal(first.hasMore, true);
    await isolated.insert(auditLogs).values({ action: "fixture.pagecap", targetType: "fixture" });
    const last = await caller.export({ ...input, page: runtime.RUNTIME_EXPORT_MAX_PAGE, auditSnapshotId: first.auditSnapshotId });
    assert.equal(last.rowCount, 1);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextPage, null);
    await assert.rejects(caller.export(input), { code: "PRECONDITION_FAILED" });
    const largerPage = await caller.export({ ...input, pageSize: 1000 });
    assert.equal(largerPage.hasMore, true);
  });

  await t.test("资源与导航同筛选来源一致、时间并列排序稳定，满页末页和越界页正确终止", async () => {
    const stamp = new Date("2026-01-01T00:00:00Z");
    await isolated.insert(resources).values([
      ...[1, 2, 3].map((id) => ({ title: `paper-${id}`, subject: "scope", resourceType: "paper" as const, sourceName: "match-source", publicationYear: 2025, status: "published" as const, createdAt: stamp })),
      { title: "excluded", subject: "scope", resourceType: "paper", sourceName: "match-source", publicationYear: 2025, status: "pending" }
    ]);
    await isolated.insert(subjectDatabases).values([
      ...[1, 2, 3].map((id) => ({ name: `catalog-${id}`, subject: "scope", databaseType: "journal" as const, metadataSourceName: "match-source", latestIssuePublishedAt: new Date("2025-06-01T00:00:00Z"), updatedAt: stamp })),
      { name: "excluded-subject", subject: "other", databaseType: "journal", metadataSourceName: "match-source", latestIssuePublishedAt: stamp },
      { name: "excluded-year", subject: "scope", databaseType: "journal", metadataSourceName: "match-source", latestIssuePublishedAt: stamp },
      { name: "excluded-status", subject: "scope", databaseType: "journal", metadataSourceName: "match-source", latestIssuePublishedAt: new Date("2025-06-01T00:00:00Z"), status: "pending" }
    ]);
    const input = { object: "resourceSearch" as const, keyword: "match-source", subject: "scope", fromYear: 2025, toYear: 2025 };
    for (const format of ["json", "csv"] as const) {
      for (const pageSize of [1, 2, 3, 1000]) {
        const titles: unknown[] = [];
        let page: number | null = 1;
        while (page !== null) {
          assert.ok(page <= Math.ceil(6 / pageSize));
          const result = await caller.export({ ...input, format, pageSize, page });
          titles.push(...decode(result).map((row) => row.title));
          assert.equal(result.hasMore, titles.length < 6);
          assert.equal(result.truncated, result.hasMore);
          assert.equal(result.nextPage, result.hasMore ? page + 1 : null);
          assert.equal(Object.hasOwn(result, "auditSnapshotId"), false);
          page = result.nextPage!;
        }
        assert.deepEqual(titles, ["paper-3", "paper-2", "paper-1", "catalog-3", "catalog-2", "catalog-1"]);
        const beyond = await caller.export({ ...input, format, pageSize, page: Math.ceil(6 / pageSize) + 1 });
        assert.equal(beyond.rowCount, 0);
        assert.equal(beyond.hasMore, false);
        assert.equal(beyond.nextPage, null);
      }
    }
    const papers = await caller.export({ ...input, resourceType: "paper" });
    assert.equal(papers.rowCount, 3);
    assert.ok(decode(papers).every((row) => row.sourceKind === "resource"));
    const empty = await caller.export({ ...input, keyword: "absent" });
    assert.equal(empty.rowCount, 0);
    assert.equal(empty.hasMore, false);
    assert.equal(empty.nextPage, null);
  });

  await t.test("每源超过10000仍完整遍历，合并页数超限明确拒绝且增大页长可继续", async () => {
    const totalPerSource = 10_001;
    for (const source of ["resource", "catalog"] as const) {
      const title = `full-traversal-${source}`;
      for (let index = 0; index < totalPerSource; index += 500) {
        if (source === "resource") {
          await isolated.insert(resources).values(Array.from({ length: Math.min(500, totalPerSource - index) }, () => ({ title, subject: "full-traversal", resourceType: "paper" as const, status: "published" as const })));
        } else {
          await isolated.insert(subjectDatabases).values(Array.from({ length: Math.min(500, totalPerSource - index) }, () => ({ name: title, subject: "full-traversal", databaseType: "journal" as const })));
        }
      }
      const input = { object: "resourceSearch" as const, keyword: title, pageSize: 1000 };
      const seen = new Set<number>();
      for (let page = 1; page <= Math.ceil(totalPerSource / 1000); page++) {
        const result = await caller.export({ ...input, page });
        assert.equal(result.rowCount, page === 11 ? 1 : 1000);
        assert.equal(result.hasMore, page < 11);
        assert.equal(result.nextPage, result.hasMore ? page + 1 : null);
        assert.equal(result.truncated, result.hasMore);
        for (const row of decode(result)) {
          assert.equal(row.sourceKind, source);
          assert.equal(seen.has(Number(row.id)), false);
          seen.add(Number(row.id));
        }
      }
      assert.equal(seen.size, totalPerSource);
    }
    for (const format of ["json", "csv"] as const) {
      await assert.rejects(caller.export({ object: "resourceSearch", keyword: "full-traversal", format, pageSize: 1 }), { code: "PRECONDITION_FAILED" });
      const seen = new Set<string>();
      let page: number | null = 1;
      while (page !== null) {
        assert.ok(page <= 21);
        const result = await caller.export({ object: "resourceSearch", keyword: "full-traversal", format, pageSize: 1000, page });
        for (const row of decode(result)) {
          const key = `${row.sourceKind}:${row.id}`;
          assert.equal(seen.has(key), false);
          seen.add(key);
        }
        assert.equal(result.hasMore, seen.size < 2 * totalPerSource);
        assert.equal(result.nextPage, result.hasMore ? page + 1 : null);
        assert.equal(result.truncated, result.hasMore);
        page = result.nextPage!;
      }
      assert.equal(seen.size, 2 * totalPerSource);
    }
  });

  await t.test("文稿精确满页即结束，归档排除且错误修订血缘不能泄露哈希", async () => {
    await isolated.insert(researchManuscripts).values([
      { id: 1, projectId: 1, title: "manuscript-1", createdBy: 7, currentRevisionId: 1 },
      { id: 2, projectId: 1, title: "manuscript-2", createdBy: 7, currentRevisionId: 1 },
      { id: 3, projectId: 1, title: "archived", createdBy: 7, archivedAt: new Date() }
    ]);
    await isolated.insert(manuscriptRevisions).values({ id: 1, projectId: 1, manuscriptId: 1, revisionNo: 1, contentHash: "safe-hash", idempotencyKey: "revision-1", createdBy: 7 });
    for (const format of ["json", "csv"] as const) {
      for (const pageSize of [1, 2, 1000]) {
        const rows: Record<string, unknown>[] = [];
        let page: number | null = 1;
        while (page !== null) {
          assert.ok(page <= Math.ceil(2 / pageSize));
          const result = await caller.export({ object: "researchManuscript", format, pageSize, page });
          rows.push(...decode(result));
          assert.equal(result.hasMore, rows.length < 2);
          assert.equal(result.truncated, result.hasMore);
          assert.equal(result.nextPage, result.hasMore ? page + 1 : null);
          page = result.nextPage!;
        }
        assert.equal(rows.find((row) => Number(row.manuscriptId) === 1)!.currentRevisionContentHash, "safe-hash");
        assert.equal(rows.find((row) => Number(row.manuscriptId) === 2)!.currentRevisionContentHash, format === "json" ? null : "");
        const beyond = await caller.export({ object: "researchManuscript", format, pageSize, page: Math.ceil(2 / pageSize) + 1 });
        assert.equal(beyond.rowCount, 0);
        assert.equal(beyond.hasMore, false);
        assert.equal(beyond.nextPage, null);
      }
    }
  });

  await t.test("成功、契约失败、输入失败及真实SQL失败均留受控审计，不存筛选或错误原文", async () => {
    const privateKeyword = "PRIVATE_KEYWORD_SENTINEL";
    const privateSubject = "PRIVATE_SUBJECT_SENTINEL";
    const privateError = "PRIVATE_SQL_SENTINEL";
    await isolated.delete(auditLogs);
    await caller.export({ object: "resourceSearch", keyword: privateKeyword, subject: privateSubject });
    await assert.rejects(caller.export({ object: "auditLog", page: 2, keyword: privateKeyword, subject: privateSubject }), { code: "PRECONDITION_FAILED" });
    await assert.rejects(caller.export({ object: "visibleGraph", page: 2, keyword: privateKeyword, subject: privateSubject }), { code: "PRECONDITION_FAILED" });
    await assert.rejects(caller.export({ object: "resourceSearch", page: 0, keyword: privateKeyword, subject: privateSubject }), { code: "BAD_REQUEST" });
    // Removing a selected column causes a real MySQL failure; audit_logs remains writable.
    await root.query(`alter table \`${databaseName}\`.resources change title \`${privateError}\` varchar(255) not null`);
    try {
      await assert.rejects(caller.export({ object: "resourceSearch", keyword: privateKeyword, subject: privateSubject }), { code: "INTERNAL_SERVER_ERROR" });
    } finally {
      await root.query(`alter table \`${databaseName}\`.resources change \`${privateError}\` title varchar(255) not null`);
    }
    const audits = await isolated.select().from(auditLogs).where(eq(auditLogs.requestId, requestId)).orderBy(desc(auditLogs.id));
    assert.equal(audits.length, 5);
    assert.equal(audits.filter((row) => row.outcome === "success").length, 1);
    assert.deepEqual(audits.filter((row) => row.outcome === "failure").map((row) => row.reason).sort(), ["BAD_REQUEST", "INTERNAL_SERVER_ERROR", "PRECONDITION_FAILED", "PRECONDITION_FAILED"].sort());
    for (const row of audits) {
      assert.equal(row.action, "runtime.export");
      assert.equal(row.targetType, "runtime_export");
      assert.equal(row.actorId, 7);
      assert.equal(row.actorRole, "admin");
      assert.ok(!/keyword|subject|select |unknown column|failed query|PRIVATE_/i.test(JSON.stringify(row)));
    }
  });
});
