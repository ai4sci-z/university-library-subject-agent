import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("资源与审计导出在隔离 MySQL 中核对筛选、分页边界与字段隔离", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const [{ db, pool }, { resources, subjectDatabases, auditLogs }, { eq, like }, { appRouter }, { parseCsv }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/api/root.ts"), import("../src/lib/csv-parser.ts")
  ]);
  const marker = `export-${randomUUID()}`;
  const privateSentinel = "EXPORT_PRIVATE_SENTINEL";
  t.after(async () => {
    try {
      await db.delete(resources).where(like(resources.sourceName, `${marker}%`));
      await db.delete(subjectDatabases).where(like(subjectDatabases.metadataSourceName, `${marker}%`));
      await db.delete(auditLogs).where(like(auditLogs.requestId, `${marker}%`));
    } finally { await pool.end(); }
  });
  const anonymous = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public` });
  const admin = appRouter.createCaller({ user: { id: 3, role: "admin", name: "测试管理员" }, authMethod: "local", requestId: `${marker}-admin` });

  await t.test("资源导出只含已发布且匹配筛选的完整结果，不受列表分页影响", async () => {
    const common = {
      subject: "工学", resourceType: "paper" as const, sourceName: marker,
      description: privateSentinel, metadata: { internal: privateSentinel },
      tableOfContents: privateSentinel, url: "https://example.edu/official",
      author: "测试作者", publicationYear: 2026, createdAt: new Date("2026-09-14T00:00:00Z")
    };
    await db.insert(resources).values([
      { ...common, title: `=1+1 ${marker}`, status: "published" },
      { ...common, title: `正常标题 ${marker}`, status: "published" },
      { ...common, title: `其他学科 ${marker}`, subject: "哲学", status: "published" },
      { ...common, title: `其他类型 ${marker}`, resourceType: "news", status: "published" },
      ...(["pending", "draft", "rejected", "archived"] as const).map((status) => ({ ...common, title: `${status} ${marker}`, status }))
    ]);
    const filters = { keyword: marker, subject: "工学", type: "paper", pageSize: 1, page: 2 };
    const page = await anonymous.resources.list(filters);
    assert.equal(page.total, 2);
    assert.equal(page.items.length, 1);
    const csv = await anonymous.resources.export(filters);
    const rows = parseCsv(csv);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row["标题"]).sort(), [`'=1+1 ${marker}`, `正常标题 ${marker}`].sort());
    assert.ok(rows.every((row) => row["学科"] === "工学" && row["资源类型"] === "paper" && row["来源机构"] === marker));
    assert.ok(rows.every((row) => row["官方入口"] === common.url && row["入库时间"] === common.createdAt.toISOString()));
    assert.equal(csv.includes(privateSentinel), false);
    assert.deepEqual(Object.keys(rows[0]), ["资源编号", "标题", "学科", "资源类型", "作者/来源", "来源机构", "官方入口", "年份", "引用数", "入库时间", "sourceKind", "source", "id", "详情入口", "导出时间"]);
    assert.ok(rows.every((row) => row.sourceKind === "resource" && row.source === "resources" && row["导出时间"]));
    const jsonText = await anonymous.resources.export({ ...filters, format: "json" });
    const json = JSON.parse(jsonText);
    assert.equal(json.schemaVersion, "resource-search-export-v1");
    assert.equal(json.scope, "resources");
    assert.equal(json.rowCount, rows.length);
    assert.deepEqual(json.items.map((row: { id: number }) => String(row.id)), rows.map((row) => row.id));
    assert.deepEqual(json.items.map((row: { title: string }) => row.title).sort(), [`=1+1 ${marker}`, `正常标题 ${marker}`].sort());
    assert.ok(json.items.every((row: { sourceName: string; exportedAt: string }) => row.sourceName === marker && row.exportedAt === json.exportedAt));
    assert.ok(Number.isFinite(Date.parse(json.exportedAt)));
    assert.equal(jsonText.includes(privateSentinel), false);
    assert.deepEqual(Object.keys(json.items[0]), ["sourceKind", "source", "id", "title", "subject", "resourceType", "author", "sourceName", "url", "publicationYear", "citations", "detailPath", "publishedAt", "exportedAt"]);
    assert.equal(parseCsv(await anonymous.resources.export({ keyword: `${marker}-missing` })).length, 0);
    const emptyJson = JSON.parse(await anonymous.resources.export({ keyword: `${marker}-missing`, format: "json" }));
    assert.equal(emptyJson.rowCount, 0);
    assert.deepEqual(emptyJson.items, []);
    await db.insert(resources).values({ ...common, title: "仅来源机构匹配", sourceName: `${marker}-source-only`, status: "published" });
    assert.equal(parseCsv(await anonymous.resources.export({ keyword: `${marker}-source-only` })).length, 0);
    assert.equal(parseCsv(await anonymous.resources.export({ scope: "all", keyword: `${marker}-source-only` })).length, 1);
    assert.equal((await anonymous.resources.list({ keyword: `${marker}-source-only` })).total, 0);
  });

  await t.test("统一导出覆盖 catalog-only、混合筛选、公开字段与 CSV 注入保护", async () => {
    await db.insert(subjectDatabases).values([
      { name: `=catalog ${marker}`, subject: "工学", databaseType: "database", publisher: "Catalog Publisher",
        metadataSourceName: `${marker}-source`, url: "https://example.edu/catalog", description: privateSentinel,
        latestIssuePublishedAt: new Date("2026-06-01T00:00:00Z"), status: "published" },
      { name: `old ${marker}`, subject: "工学", databaseType: "database", metadataSourceName: `${marker}-source`,
        latestIssuePublishedAt: new Date("2024-06-01T00:00:00Z"), status: "published" },
      { name: `hidden ${marker}`, subject: "工学", databaseType: "database", metadataSourceName: `${marker}-source`,
        latestIssuePublishedAt: new Date("2026-06-01T00:00:00Z"), status: "draft" }
    ]);
    const catalogFilters = { keyword: `${marker}-source`, type: "database" as const, fromYear: 2026, toYear: 2026 };
    const catalogSearch = await anonymous.resources.unifiedSearch({ ...catalogFilters, pageSize: 1 });
    const catalogOnly = parseCsv(await anonymous.resources.export({ scope: "all", ...catalogFilters }));
    assert.equal(catalogSearch.total, catalogOnly.length);
    assert.equal(catalogSearch.items[0]?.detailPath, catalogOnly[0]?.["详情入口"]);
    assert.equal(catalogOnly.length, 1);
    assert.equal(catalogOnly[0].sourceKind, "catalog");
    assert.equal(catalogOnly[0].source, "subject_databases");
    assert.equal(catalogOnly[0]["标题"], `'=catalog ${marker}`);
    assert.match(catalogOnly[0]["详情入口"], /^\/journals\/db-journal-\d+$/);
    assert.equal(catalogOnly[0]["年份"], "2026");
    assert.equal(JSON.stringify(catalogOnly).includes(privateSentinel), false);

    const mixed = parseCsv(await anonymous.resources.export({ scope: "all", keyword: marker, subject: "工学", fromYear: 2026, toYear: 2026 }));
    assert.deepEqual(new Set(mixed.map((row) => row.sourceKind)), new Set(["resource", "catalog"]));
    assert.ok(mixed.every((row) => row["导出时间"]));
    assert.equal(mixed.some((row) => row["标题"].includes("hidden") || row["标题"].includes("old")), false);
    const mixedSearch = await anonymous.resources.unifiedSearch({ keyword: marker, subject: "工学", fromYear: 2026, toYear: 2026 });
    assert.equal(mixedSearch.total, mixed.length);
    assert.deepEqual(mixedSearch.items.map((row) => `${row.sourceKind}:${row.id}`).sort(), mixed.map((row) => `${row.sourceKind}:${row.id}`).sort());
    for (const sort of ["recent", "year_asc", "year_desc"] as const) {
      const filters = { scope: "all" as const, keyword: marker, subject: "工学", sort };
      const csvRows = parseCsv(await anonymous.resources.export(filters));
      const jsonText = await anonymous.resources.export({ ...filters, format: "json" });
      const output = JSON.parse(jsonText);
      assert.equal(output.scope, "all");
      assert.equal(output.rowCount, csvRows.length);
      assert.deepEqual(output.items.map((row: { sourceKind: string; id: number }) => `${row.sourceKind}:${row.id}`), csvRows.map((row) => `${row.sourceKind}:${row.id}`));
      assert.deepEqual(output.items.map((row: { detailPath: string }) => row.detailPath), csvRows.map((row) => row["详情入口"]));
      assert.ok(output.items.every((row: { exportedAt: string }) => row.exportedAt === output.exportedAt));
      assert.equal(jsonText.includes(privateSentinel), false);
    }
  });

  await t.test("统一导出超过一万条时明确拒绝而不是截断", async () => {
    const bulkSource = `${marker}-bulk`;
    const batchSize = 500;
    for (let offset = 0; offset < 10_001; offset += batchSize) {
      const size = Math.min(batchSize, 10_001 - offset);
      await db.insert(subjectDatabases).values(Array.from({ length: size }, (_, index) => ({
        name: `bulk-${offset + index}-${marker}`, subject: "工学" as const, databaseType: "database" as const,
        metadataSourceName: bulkSource, status: "published" as const
      })));
    }
    await assert.rejects(anonymous.resources.export({ scope: "all", keyword: bulkSource, type: "database" }), {
      code: "BAD_REQUEST", message: /10001.*10000/
    });
    await assert.rejects(anonymous.resources.export({ scope: "all", keyword: bulkSource, type: "database", format: "json" }), {
      code: "BAD_REQUEST", message: /10001.*10000/
    });
  });

  await t.test("检索和资源导出会以安全摘要进入审计页，可按操作者、时间和类型对账", async () => {
    const rows = await db.select({ actorId: auditLogs.actorId, actorRole: auditLogs.actorRole, action: auditLogs.action, targetType: auditLogs.targetType, requestId: auditLogs.requestId, afterValue: auditLogs.afterValue, outcome: auditLogs.outcome, reason: auditLogs.reason })
      .from(auditLogs).where(like(auditLogs.requestId, `${marker}-public%`));
    assert.ok(rows.some((row) => row.action === "resource.search.unified" && row.actorRole === "anonymous" && row.targetType === "search"));
    assert.ok(rows.some((row) => row.action === "resource.export" && row.actorRole === "anonymous" && row.targetType === "resource_export"));
    assert.ok(rows.every((row) => row.actorId === null));
    assert.ok(rows.some((row) => row.action === "resource.export" && row.outcome === "failure" && row.reason === "BAD_REQUEST"));
    for (const format of ["csv", "json"]) {
      assert.ok(rows.some((row) => row.action === "resource.export" && row.outcome === "success" && (row.afterValue as { format?: string }).format === format));
      assert.ok(rows.some((row) => row.action === "resource.export" && row.outcome === "failure" && (row.afterValue as { format?: string }).format === format));
    }
    for (const row of rows) {
      const payload = row.afterValue as Record<string, unknown>;
      assert.equal("subject" in payload, false);
      assert.equal("keyword" in payload, false);
      assert.equal(typeof payload.keywordPresent, "boolean");
      assert.equal(typeof payload.subjectPresent, "boolean");
      assert.equal(JSON.stringify(payload).includes(marker), false);
    }
    const byType = await admin.audit.list({ action: "resource.export", actorRole: "anonymous", page: 1, pageSize: 100 });
    assert.ok(byType.items.some((row) => row.requestId === `${marker}-public` && row.actorId === null));
  });

  await t.test("审计按中国自然日起止筛选，与列表一致且不导出快照或地址哈希", async () => {
    const common = { action: marker, targetType: "resource", actorId: 3, actorRole: "admin", outcome: "success", requestId: `${marker}-fixture`, beforeValue: { secret: privateSentinel }, afterValue: { secret: privateSentinel }, ipHash: privateSentinel };
    await db.insert(auditLogs).values([
      { ...common, targetId: "before", createdAt: new Date("2026-09-13T15:59:59Z") },
      { ...common, targetId: "start", createdAt: new Date("2026-09-13T16:00:00Z") },
      { ...common, targetId: "end", createdAt: new Date("2026-09-14T15:59:59Z") },
      { ...common, targetId: "after", createdAt: new Date("2026-09-14T16:00:00Z") },
      { ...common, targetId: "failed", outcome: "failure", createdAt: new Date("2026-09-14T01:00:00Z") },
      { ...common, targetId: "other-actor", actorId: 4, createdAt: new Date("2026-09-14T01:00:00Z") },
      { ...common, targetId: "other-type", targetType: "expert", createdAt: new Date("2026-09-14T01:00:00Z") }
    ]);
    const filters = { action: marker, actorId: 3, targetType: "resource", outcome: "success" as const,
      from: "2026-09-14T00:00:00.000+08:00", to: "2026-09-14T23:59:59.999+08:00" };
    const page = await admin.audit.list({ ...filters, pageSize: 1, page: 2 });
    assert.equal(page.total, 2);
    assert.equal(page.items[0].targetId, "start");
    const csv = await admin.audit.export(filters);
    const rows = parseCsv(csv);
    assert.deepEqual(rows.map((row) => row["目标标识"]), ["end", "start"]);
    assert.deepEqual(rows.map((row) => row["时间"]), ["2026-09-14T15:59:59.000Z", "2026-09-13T16:00:00.000Z"]);
    assert.equal(csv.includes(privateSentinel), false);
    assert.deepEqual(Object.keys(rows[0]), ["时间", "操作者", "角色", "操作", "目标类型", "目标标识", "结果", "请求标识", "原因", "导出时间"]);
    assert.ok(rows.every((row) => Number.isFinite(Date.parse(row["导出时间"]))));
    assert.equal(new Set(rows.map((row) => row["导出时间"])).size, 1);
    await assert.rejects(anonymous.audit.export(filters), { code: "UNAUTHORIZED" });
    for (const role of ["user", "expert"] as const) {
      const caller = appRouter.createCaller({ user: { id: 1, role, name: "测试用户" }, authMethod: "local", requestId: `${marker}-${role}` });
      await assert.rejects(caller.audit.export(filters), { code: "FORBIDDEN" });
    }
  });
});

test("资源审计纯测试：共享分页、最小载荷与失败保真", async (t) => {
  const { db } = await import("../src/db/client.ts");
  const { resourcesRouter } = await import("../src/api/resources.ts");
  const { TRPCError } = await import("@trpc/server");
  type AuditRow = typeof import("../src/db/schema.ts").auditLogs.$inferInsert;
  const filters = { keyword: "PRIVATE_KEYWORD", subject: "PRIVATE_SUBJECT", type: "paper" as const, page: 501, pageSize: 2 };
  const caller = resourcesRouter.createCaller({ user: { id: 37, name: "unit", role: "user" }, authMethod: "local", requestId: "resource-audit-unit" });

  await t.test("统一检索保留helper完整计数和分页并补详情入口", async (t) => {
    const saved: AuditRow[] = [];
    t.mock.method(db, "select", () => { throw new Error("Unexpected direct select"); });
    const transaction = t.mock.method(db, "transaction", async () => ({
      items: [{ sourceKind: "resource", id: 12 }, { sourceKind: "catalog", id: 14 }],
      total: 10_008, sources: { resources: 6_001, catalogs: 4_007 }, truncated: false
    }) as never);
    t.mock.method(db, "insert", () => ({ values: async (row: AuditRow) => { saved.push(row); } }) as never);
    const result = await caller.unifiedSearch(filters);
    assert.equal(transaction.mock.callCount(), 1);
    assert.deepEqual(result.items.map((row) => row.detailPath), ["/resources/db-resource-12", "/journals/db-journal-14"]);
    assert.deepEqual([result.page, result.pageSize, result.total, result.truncated], [501, 2, 10_008, false]);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.actorId, 37);
    assert.equal(saved[0]!.outcome, "success");
    const payload = saved[0]!.afterValue as Record<string, unknown>;
    assert.equal(payload.keywordPresent, true);
    assert.equal(payload.subjectPresent, true);
    assert.equal(payload.resourceCount, 6_001);
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_KEYWORD|PRIVATE_SUBJECT/);
  });

  await t.test("空资源导出成功只保存存在标记和计数", async (t) => {
    const saved: AuditRow[] = [];
    let calls = 0;
    t.mock.method(db, "select", () => {
      const rows = calls++ === 0 ? [{ value: 0 }] : [];
      const query = Object.assign(Promise.resolve(rows), { orderBy: () => query, limit: () => query });
      return { from: () => ({ where: () => query }) } as never;
    });
    t.mock.method(db, "insert", () => ({ values: async (row: AuditRow) => { saved.push(row); } }) as never);
    const csv = await caller.export(filters);
    assert.match(csv, /导出时间/);
    assert.equal(saved.length, 1);
    const payload = saved[0]!.afterValue as Record<string, unknown>;
    assert.equal(payload.subjectPresent, true);
    assert.equal(payload.keywordPresent, true);
    assert.equal(payload.rowCount, 0);
    assert.equal(payload.scope, "resources");
    assert.equal(saved[0]!.outcome, "success");
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_KEYWORD|PRIVATE_SUBJECT/);
  });

  for (const method of ["unifiedSearch", "export"] as const) {
    for (const businessError of [false, true]) {
      for (const auditFails of [false, true]) {
        await t.test(`${method} ${businessError ? "业务" : "内部"}失败，审计${auditFails ? "失败" : "成功"}仍保留原异常`, async (t) => {
          const original = businessError ? new TRPCError({ code: "BAD_REQUEST", message: "PRIVATE_PROVIDER_ERROR" }) : new Error("PRIVATE_PROVIDER_ERROR");
          t.mock.method(db, "transaction", async () => { throw original; });
          t.mock.method(db, "select", () => { throw original; });
          const saved: AuditRow[] = [];
          t.mock.method(db, "insert", () => ({ values: async (row: AuditRow) => {
            saved.push(row);
            if (auditFails) throw new Error("PRIVATE_AUDIT_ERROR");
          } }) as never);
          await assert.rejects(caller[method](filters), (error: Error) => error === original || error.cause === original);
          assert.equal(saved.length, 1);
          assert.equal(saved[0]!.outcome, "failure");
          assert.equal(saved[0]!.reason, businessError ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR");
          const payload = saved[0]!.afterValue as Record<string, unknown>;
          assert.equal(payload.keywordPresent, true);
          assert.equal(payload.subjectPresent, true);
          assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_/);
        });
      }
    }
  }
});
