import assert from "node:assert/strict";
import { test } from "node:test";
import type { SQL } from "drizzle-orm";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("期刊 CSV 重导入保留管理员停用状态并写入来源映射", { skip: !enabled }, async (t) => {
  const [{ db, pool }, schema, orm, { appRouter }, { applyJournalImport }, { parseCsv }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"), import("../src/api/root.ts"), import("../scripts/journal-import.ts"), import("../src/lib/csv-parser.ts")
  ]);
  const marker = `journal-import-${Date.now()}`;
  let id = 0;
  let publicId = 0;
  t.after(async () => {
    try {
      await db.delete(schema.subjectDatabases).where(orm.like(schema.subjectDatabases.name, `${marker}%`));
      await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    } finally { await pool.end(); }
  });

  const [inserted] = await db.insert(schema.subjectDatabases).values({
    name: marker, subject: "工学", databaseType: "journal", status: "archived", sortOrder: 99,
    publisher: "旧出版机构", url: "https://old.example.edu", metadataSourceName: "旧来源", accessType: "public", isCore: true
  });
  id = Number(inserted.insertId);

  const result = await applyJournalImport([
    {
      name: marker, subject: "工学", publisher: "新出版机构", official_url: "https://journal.example.edu",
      metadata_source_name: "期刊官方网站", metadata_source_url: "https://journal.example.edu/about"
    },
    {
      name: `${marker}-public`, subject: "工学", publisher: "公开出版机构", official_url: "https://public.example.edu",
      metadata_source_name: "公开期刊官方网站", metadata_source_url: "https://public.example.edu/about"
    }
  ]);
  assert.deepEqual(result, { ok: true, created: 1, updated: 1, invalidRows: 0, failedRows: 0, errors: [] });

  const [row] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, id));
  const [publicRow] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, `${marker}-public`));
  publicId = Number(publicRow?.id ?? 0);
  assert.equal(row?.status, "archived");
  assert.equal(row?.publisher, "新出版机构");
  assert.equal(row?.url, "https://journal.example.edu");
  assert.equal(row?.metadataSourceName, "期刊官方网站");
  assert.equal(row?.metadataSourceUrl, "https://journal.example.edu/about");
  assert.equal(row?.accessType, "public");
  assert.equal(row?.sortOrder, 99);
  assert.equal(row?.isCore, true);

  await t.test("缺省及空列的再次导入不清空已完善资料", async () => {
    const variants: Record<string, string>[] = [{}, { official_url: "", metadata_source_name: "", metadata_source_url: "" }];
    for (const extra of variants) {
      const repeat = await applyJournalImport([{ name: marker, subject: "工学", publisher: "新版出版社", ...extra }]);
      assert.equal(repeat.ok, true);
      const [preserved] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, id));
      assert.equal(preserved?.url, row?.url);
      assert.equal(preserved?.metadataSourceName, row?.metadataSourceName);
      assert.equal(preserved?.metadataSourceUrl, row?.metadataSourceUrl);
      assert.equal(preserved?.status, "archived");
    }
  });

  await t.test("同名非期刊拒绝导入且无副作用", async () => {
    const name = `${marker}-nonjournal`;
    await db.insert(schema.subjectDatabases).values({ name, subject: "工学", databaseType: "database", status: "published", url: "https://catalog.example.edu" });
    const collision = await applyJournalImport([{ name, subject: "工学", official_url: "https://wrong.example.edu" }]);
    assert.deepEqual([collision.created, collision.updated, collision.invalidRows, collision.failedRows], [0, 0, 0, 1]);
    const [preserved] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, name));
    assert.equal(preserved?.databaseType, "database");
    assert.equal(preserved?.url, "https://catalog.example.edu");
  });

  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  const search = await publicCaller.resources.unifiedSearch({ keyword: `${marker}-public`, page: 1, pageSize: 20 });
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0]?.sourceName, "公开期刊官方网站");
  assert.equal(search.items[0]?.url, "https://public.example.edu");
  const exported = parseCsv(await publicCaller.resources.export({ scope: "all", keyword: `${marker}-public`, page: 1, pageSize: 20 }));
  assert.equal(exported.length, 1);
  assert.equal(exported[0]?.["来源机构"], "公开期刊官方网站");
  assert.equal(exported[0]?.["官方入口"], "https://public.example.edu");

  await t.test("SELECT 后撤回仍保持隐藏，类型变化则拒绝写入", async () => {
    for (const change of [{ status: "archived" as const }, { databaseType: "database" as const }]) {
      const racingDb = new Proxy(db, {
        get(target, property, receiver) {
          if (property !== "update") return Reflect.get(target, property, receiver);
          return () => ({ set: (values: typeof schema.subjectDatabases.$inferInsert) => ({
            where: async (condition: SQL | undefined) => {
              await db.update(schema.subjectDatabases).set(change).where(orm.eq(schema.subjectDatabases.id, publicId));
              return db.update(schema.subjectDatabases).set(values).where(condition);
            }
          }) });
        }
      });
      const raceResult = await applyJournalImport([{ name: `${marker}-public`, subject: "工学", publisher: "并发更新出版社" }], racingDb);
      assert.equal(raceResult.ok, "status" in change);
      const [preserved] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, publicId));
      assert.equal(preserved?.status, "archived");
      if ("databaseType" in change) assert.equal(preserved?.databaseType, "database");
      assert.equal((await publicCaller.resources.unifiedSearch({ keyword: `${marker}-public` })).items.length, 0);
      assert.equal(parseCsv(await publicCaller.resources.export({ scope: "all", keyword: `${marker}-public` })).length, 0);
    }
  });
});
