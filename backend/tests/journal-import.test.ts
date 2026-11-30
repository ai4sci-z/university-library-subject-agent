import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  applyJournalImport,
  buildJournalImportPlan,
  JOURNAL_IMPORT_HEADERS
} from "../scripts/journal-import.ts";
import { JOURNAL_SOURCE_FIELD_MAPPING } from "../src/lib/academic-metadata.ts";

type FixtureRow = Record<string, unknown> & { id: number; databaseType: string; status: string };
function fixtureDatabase(rows: FixtureRow[], beforeUpdate?: () => void, fail?: "read" | "write") {
  const updates: Record<string, unknown>[] = [];
  const inserts: Record<string, unknown>[] = [];
  const error = () => { throw new Error("Failed SQL; params=RAW_ROW_SENTINEL; password=SECRET_SENTINEL"); };
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => {
      if (fail === "read") error();
      return rows.map((row) => ({ ...row }));
    } }) }) }),
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => {
      beforeUpdate?.();
      if (fail === "write") error();
      updates.push(values);
      Object.assign(rows[0]!, values);
      return [{ affectedRows: 1 }];
    } }) }),
    insert: () => ({ values: async (values: Record<string, unknown>) => {
      if (fail === "write") error();
      inserts.push(values);
      return [{ insertId: 1 }];
    } })
  };
  return { database: database as unknown as NonNullable<Parameters<typeof applyJournalImport>[1]>, updates, inserts };
}

test("重导入更新 payload 不含状态，读取之后的管理员撤回不会被覆盖", async () => {
  const row: FixtureRow = { id: 1, name: "期刊", subject: "工学", databaseType: "journal", status: "published" };
  const fixture = fixtureDatabase([row], () => { row.status = "archived"; });
  await applyJournalImport([{ name: "期刊", subject: "工学", publisher: "更新出版社" }], fixture.database);
  assert.equal(row.status, "archived");
  assert.equal(Object.hasOwn(fixture.updates[0]!, "status"), false);
  assert.equal(Object.hasOwn(fixture.updates[0]!, "databaseType"), false);
});

test("旧版或空列清单不擦除管理员已补齐的来源、入口、访问方式和排序", async () => {
  const row: FixtureRow = { id: 1, databaseType: "journal", status: "archived", url: "https://journal.example.edu",
    metadataSourceName: "管理员来源", metadataSourceUrl: "https://journal.example.edu/about", isCore: true,
    accessType: "public", sortOrder: 99, englishName: "Journal" };
  const fixture = fixtureDatabase([row]);
  await applyJournalImport([{ name: "期刊", subject: "工学", publisher: "更新出版社" }], fixture.database);
  await applyJournalImport([{ name: "期刊", subject: "工学", official_url: "", metadata_source_name: " ", metadata_source_url: "", is_core: "" }], fixture.database);
  assert.equal(row.url, "https://journal.example.edu");
  assert.equal(row.metadataSourceName, "管理员来源");
  assert.equal(row.metadataSourceUrl, "https://journal.example.edu/about");
  assert.equal(row.isCore, true);
  assert.equal(row.englishName, "Journal");
  assert.equal(row.accessType, "public");
  assert.equal(row.sortOrder, 99);
  await applyJournalImport([{ name: "期刊", subject: "工学", is_core: "0" }], fixture.database);
  assert.equal(row.isCore, false, "明确提供 false 仍应更新");
});

test("同名非期刊和重复业务键拒绝写入，不改变对象类型", async () => {
  for (const rows of [
    [{ id: 1, databaseType: "database", status: "published" }],
    [{ id: 1, databaseType: "journal", status: "archived" }, { id: 2, databaseType: "journal", status: "published" }]
  ]) {
    const fixture = fixtureDatabase(rows);
    const result = await applyJournalImport([{ name: "同名记录", subject: "工学" }], fixture.database);
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 1);
    assert.equal(fixture.updates.length + fixture.inserts.length, 0);
  }
});

test("入口和来源链接拒绝 HTTP、凭据、无效地址，别名冲突不静默覆盖", () => {
  const credentialFixture = new URL("https://journal.example.edu");
  credentialFixture.username = "fixture-user";
  credentialFixture.password = "SECRET_SENTINEL";
  for (const column of ["official_url", "url", "metadata_source_url", "source_url"]) {
    for (const url of ["http://journal.example.edu", credentialFixture.href, "https://user@journal.example.edu", "invalid", "https://jour\nnal.example.edu"]) {
      const plan = buildJournalImportPlan([{ name: "期刊", subject: "工学", [column]: url }]);
      assert.equal(plan.invalidRows, 1, `${column} 应拒绝不安全地址`);
      assert.deepEqual(plan.errors[0]?.fields, [column]);
      assert.doesNotMatch(JSON.stringify(plan.errors), /SECRET_SENTINEL/);
    }
  }
  assert.equal(buildJournalImportPlan([{ name: "期刊", subject: "工学", official_url: "https://a.example.edu", url: "https://b.example.edu" }]).invalidRows, 1);
  assert.equal(buildJournalImportPlan([{ name: "期刊", subject: "工学", official_url: "https://a.example.edu", url: "" }]).records[0]?.values.url, "https://a.example.edu");
});

test("超长字段和无效布尔值在入库前拒绝，错误不含原始行", () => {
  for (const [column, value] of Object.entries({ name: "N".repeat(161), subject: "S".repeat(41), english_name: "E".repeat(256),
    publisher: "P".repeat(161), issn: "I".repeat(41), publication_period: "P".repeat(81), language: "L".repeat(41),
    metadata_source_name: "M".repeat(161), official_url: `https://journal.example.edu/${"a".repeat(500)}`,
    description: "长".repeat(22_000), is_core: "not-boolean" })) {
    const plan = buildJournalImportPlan([{ name: "期刊", subject: "工学", [column]: value }]);
    assert.equal(plan.invalidRows, 1, `${column} 应在入库前失败`);
    assert.deepEqual(plan.errors[0]?.fields, [column]);
    assert.equal(JSON.stringify(plan.errors).includes(value), false);
  }
});

test("数据库读取和写入失败返回安全计数，不抛出 SQL 或原始行", async () => {
  for (const fail of ["read", "write"] as const) {
    for (const rows of [[], [{ id: 1, databaseType: "journal", status: "published" }]]) {
      const fixture = fixtureDatabase(rows, undefined, fail);
      const result = await applyJournalImport([{ name: "RAW_ROW_SENTINEL", subject: "工学" }], fixture.database);
      assert.equal(result.ok, false);
      assert.equal(result.created + result.updated, 0);
      assert.equal(result.invalidRows, 0);
      assert.equal(result.failedRows, 1);
      assert.equal(result.errors.length, 1);
      assert.doesNotMatch(JSON.stringify(result), /SQL|RAW_ROW_SENTINEL|SECRET_SENTINEL|password|params/);
    }
  }
});

test("部分有效的导入准确统计成功与无效行，新记录保留默认创建行为", async () => {
  const fixture = fixtureDatabase([]);
  const result = await applyJournalImport([{ name: "期刊", subject: "工学" }, { name: "缺学科" }], fixture.database);
  assert.deepEqual([result.ok, result.created, result.updated, result.invalidRows, result.failedRows], [false, 1, 0, 1, 0]);
  assert.equal(fixture.inserts.length, 1);
  assert.equal(fixture.inserts[0]?.status, "published");
  assert.equal(fixture.inserts[0]?.databaseType, "journal");
});

test("CLI 文件错误不打印异常堆栈或输入路径，也不连接数据库", () => {
  const script = new URL("../scripts/journal-import.ts", import.meta.url);
  const result = spawnSync(process.execPath, ["--import", "tsx", script.pathname, "/missing/RAW_ROW_SENTINEL.csv"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr + result.stdout, /RAW_ROW_SENTINEL|ENOENT|readFileSync| at /);
});

test("期刊 CSV 映射包含官方入口和来源字段", () => {
  assert.equal(JOURNAL_SOURCE_FIELD_MAPPING.official_url, "url");
  assert.equal(JOURNAL_SOURCE_FIELD_MAPPING.metadata_source_name, "metadataSourceName");
  assert.equal(JOURNAL_SOURCE_FIELD_MAPPING.metadata_source_url, "metadataSourceUrl");
  assert.ok(JOURNAL_IMPORT_HEADERS.includes("official_url"));
  assert.ok(JOURNAL_IMPORT_HEADERS.includes("metadata_source_name"));
  assert.ok(JOURNAL_IMPORT_HEADERS.includes("metadata_source_url"));
});

test("期刊 CSV 计划保留有效行并明确报告无效行", () => {
  const plan = buildJournalImportPlan([
    {
      name: "有效期刊", subject: "工学", official_url: "https://journal.example.edu",
      metadata_source_name: "期刊官网", metadata_source_url: "https://journal.example.edu/about"
    },
    { name: "缺学科" },
    { name: "错误来源", subject: "工学", official_url: "http://journal.example.edu" }
  ]);

  assert.equal(plan.records.length, 1);
  assert.equal(plan.invalidRows, 2);
  assert.deepEqual(plan.errors, [
    { line: 3, fields: ["subject"], message: "缺少必填字段" },
    { line: 4, fields: ["official_url"], message: "必须使用 HTTPS URL 且不得包含用户凭据" }
  ]);
  assert.deepEqual(plan.records[0]?.values, {
    name: "有效期刊",
    subject: "工学",
    url: "https://journal.example.edu",
    metadataSourceName: "期刊官网",
    metadataSourceUrl: "https://journal.example.edu/about"
  });
});
