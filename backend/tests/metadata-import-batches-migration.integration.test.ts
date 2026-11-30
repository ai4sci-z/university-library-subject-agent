import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const ROOT_DATABASE = { host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password" } as const;
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDirectory = join(backendDirectory, "drizzle");
const migrationFile = join(migrationsDirectory, "0053_metadata_import_batches.sql");

async function migrationFolderThrough(head: 52 | 53) {
  const destination = await mkdtemp(join(tmpdir(), `subject-agent-metadata-${head}-`));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && Number(name.slice(0, 4)) <= head);
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= head);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

async function releaseProbeSql(scriptName: string) {
  const script = await readFile(join(backendDirectory, "..", "deploy", scriptName), "utf8");
  const probe = script.match(/^metadata_import_batches_migration_artifact_count\(\) \{\n[\s\S]*?^\}/m)?.[0];
  assert.ok(probe, `${scriptName} must contain the 0053 probe`);
  // Capture the real shell argument without sourcing either deployment entrypoint.
  const result = spawnSync("bash", ["-c", `set -euo pipefail
exec 3>&1
docker() { exit 99; }
compose() { printf '%s' "\${@: -1}" >&3; printf '0'; }
${probe}
metadata_import_batches_migration_artifact_count >/dev/null
`], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^select\s/);
  return result.stdout;
}

async function scalar(connection: mysql.Connection, query: string) {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(query);
  return Number(Object.values(rows[0]!)[0]);
}

async function assertCurrentShape(connection: mysql.Connection, probeSql: string) {
  assert.equal(await scalar(connection, probeSql), 20, "0053 发布探针必须识别完整的20项结构");
  assert.equal(await scalar(connection, `select count(*) from information_schema.tables
    where table_schema=database() and table_name<>'__drizzle_migrations'`), 102);
  assert.equal(await scalar(connection, "select count(*) from __drizzle_migrations"), 54);
  const [head] = await connection.query<mysql.RowDataPacket[]>("select hash from __drizzle_migrations order by created_at desc,id desc limit 1");
  assert.equal(head[0]?.hash, createHash("sha256").update(await readFile(migrationFile)).digest("hex"));
}

async function assertBatchConstraints(connection: mysql.Connection) {
  await connection.query("insert into users (id,name,email) values (9530,'Migration fixture','migration-0053@example.test')");
  const validPlan = { records: [], errors: [], summary: { inputRows: 0 } };
  await connection.query(`insert into metadata_import_batches
    (id,source_name,input_hash,rules,plan,status,created_by) values (1,'fixture',?,cast(? as json),cast(? as json),'validated',9530)`,
  ["a".repeat(64), "{}", JSON.stringify(validPlan)]);
  const [rows] = await connection.query<mysql.RowDataPacket[]>("select created_at,applied_at,result from metadata_import_batches where id=1");
  assert.ok(rows[0]?.created_at);
  assert.equal(rows[0]?.applied_at, null);
  assert.equal(rows[0]?.result, null);
  for (const [query, values] of [
    ["update metadata_import_batches set input_hash=? where id=1", ["invalid-hash"]],
    ["update metadata_import_batches set plan=cast(? as json) where id=1", [JSON.stringify({ ...validPlan, records: Array(201).fill({}) })]],
    ["update metadata_import_batches set plan=cast(? as json) where id=1", [JSON.stringify({ ...validPlan, errors: Array(201).fill({}) })]],
    ["update metadata_import_batches set plan=cast(? as json) where id=1", [JSON.stringify({ ...validPlan, summary: { inputRows: 201 } })]],
    ["update metadata_import_batches set status='applied' where id=1", []],
    ["update metadata_import_batches set applied_at=now(),result=cast('{}' as json) where id=1", []]
  ] as Array<[string, unknown[]]>) {
    await assert.rejects(connection.query(query, values), { code: "ER_CHECK_CONSTRAINT_VIOLATED" });
  }
  await assert.rejects(connection.query("update metadata_import_batches set created_by=9531 where id=1"), { code: "ER_NO_REFERENCED_ROW_2" });
  await assert.rejects(connection.query("update metadata_import_batches set parent_batch_id=2 where id=1"), { code: "ER_NO_REFERENCED_ROW_2" });
  await connection.query(`insert into metadata_import_batches
    (id,source_name,input_hash,rules,plan,status,parent_batch_id,created_by)
    select 2,source_name,input_hash,rules,plan,'invalid',id,created_by from metadata_import_batches where id=1`);
  await assert.rejects(connection.query("delete from metadata_import_batches where id=1"), { code: "ER_ROW_IS_REFERENCED_2" });
  await assert.rejects(connection.query("delete from users where id=9530"), { code: "ER_ROW_IS_REFERENCED_2" });
  await connection.query("update metadata_import_batches set status='applied',applied_at=now(),result=cast('{}' as json) where id=1");
}

test("0053 空库和0052升级形成102张应用表/54条迁移，发布探针识别部分DDL与结构漂移", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "0053迁移测试只能运行在隔离 MySQL");
  const probeSql = await releaseProbeSql("一键部署.sh");
  assert.equal(await releaseProbeSql("verify-release.sh"), probeSql);
  const through0052 = await migrationFolderThrough(52);
  const through0053 = await migrationFolderThrough(53);
  const databases = {
    fresh: `metadata_fresh_${randomUUID().replaceAll("-", "")}`,
    upgrade: `metadata_upgrade_${randomUUID().replaceAll("-", "")}`
  };
  const root = await mysql.createConnection(ROOT_DATABASE);
  const createdDatabases: string[] = [];
  let connection: mysql.Connection | null = null;
  try {
    for (const databaseName of Object.values(databases)) {
      await root.query(`create database \`${databaseName}\` character set utf8mb4 collate utf8mb4_unicode_ci`);
      createdDatabases.push(databaseName);
    }
    connection = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.fresh });
    assert.equal(await scalar(connection, probeSql), 0);
    await migrate(drizzle(connection), { migrationsFolder: through0053 });
    await assertCurrentShape(connection, probeSql);
    await assertBatchConstraints(connection);
    await migrate(drizzle(connection), { migrationsFolder: through0053 });
    await assertCurrentShape(connection, probeSql);
    assert.equal(await scalar(connection, "select count(*) from metadata_import_batches"), 2, "no-op迁移保留批次记录");
    await connection.end();

    connection = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.upgrade });
    await migrate(drizzle(connection), { migrationsFolder: through0052 });
    assert.equal(await scalar(connection, "select count(*) from __drizzle_migrations"), 53);
    assert.equal(await scalar(connection, probeSql), 0);
    await connection.query("insert into users (id,name,email) values (9520,'Legacy fixture','migration-0052@example.test')");

    const statements = (await readFile(migrationFile, "utf8")).split("--> statement-breakpoint").map((sql) => sql.trim()).filter(Boolean);
    for (const [index, statement] of statements.entries()) {
      await connection.query(statement);
      const artifacts = await scalar(connection, probeSql);
      assert.ok(artifacts > 0, "每条已提交DDL都必须留下可探测痕迹，不能判为尚未迁移");
      if (index < statements.length - 1) assert.ok(artifacts < 20, "未完成DDL不能满足完整结构契约");
      else assert.equal(artifacts, 20);
      assert.equal(await scalar(connection, "select count(*) from __drizzle_migrations"), 53, "模拟DDL落地而账本尚未写入");
    }
    // Reset only the table in this test's private schema before exercising the real migrator.
    await connection.query("drop table metadata_import_batches");
    await migrate(drizzle(connection), { migrationsFolder: through0053 });
    await assertCurrentShape(connection, probeSql);
    assert.equal(await scalar(connection, "select count(*) from users where id=9520"), 1, "升级保留历史用户");
    await assertBatchConstraints(connection);

    await connection.query("alter table metadata_import_batches drop index metadata_import_batches_created_idx, add index metadata_import_batches_created_idx (id,created_at)");
    assert.equal(await scalar(connection, probeSql), 19, "同名索引的列顺序漂移不得放行");
    await connection.query("alter table metadata_import_batches drop index metadata_import_batches_created_idx, add index metadata_import_batches_created_idx (created_at,id)");
    await connection.query("alter table metadata_import_batches alter check metadata_import_batches_hash_chk not enforced");
    assert.equal(await scalar(connection, probeSql), 19, "同名CHECK未执行不得放行");
    await connection.query("alter table metadata_import_batches alter check metadata_import_batches_hash_chk enforced");
    await connection.query("alter table metadata_import_batches drop foreign key metadata_import_batches_parent_fk");
    assert.equal(await scalar(connection, probeSql), 19, "缺失外键不得放行");
    await connection.query("alter table metadata_import_batches add constraint metadata_import_batches_parent_fk foreign key (parent_batch_id) references metadata_import_batches(id) on delete cascade on update no action");
    assert.equal(await scalar(connection, probeSql), 19, "同名外键的删除规则漂移不得放行");
    await connection.query("alter table metadata_import_batches drop foreign key metadata_import_batches_parent_fk");
    await connection.query("alter table metadata_import_batches add constraint metadata_import_batches_parent_fk foreign key (parent_batch_id) references metadata_import_batches(id) on delete restrict on update no action");
    await connection.query("alter table metadata_import_batches modify source_name varchar(80) not null");
    assert.equal(await scalar(connection, probeSql), 19, "同名列的类型漂移不得放行");
  } finally {
    if (connection) await connection.end().catch(() => undefined);
    for (const databaseName of createdDatabases) {
      await root.query(`drop database \`${databaseName}\``);
    }
    await root.end();
    await rm(through0052, { recursive: true, force: true });
    await rm(through0053, { recursive: true, force: true });
  }
});
