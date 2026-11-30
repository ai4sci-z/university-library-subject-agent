import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

async function migrationFolderThrough0049() {
  const destination = await mkdtemp(join(tmpdir(), "subject-agent-eval-0049-"));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < "0050_");
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 49);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

test("0049→0050 为跨项目评测管理聚合建立唯一具名时间索引", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "评测管理索引迁移只能运行在隔离 MySQL");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const through0049 = await migrationFolderThrough0049();
  const databaseName = `eval_management_index_${randomUUID().replaceAll("-", "")}`;
  let connection: mysql.Connection | null = null;
  try {
    await root.query(`create database \`${databaseName}\` character set utf8mb4 collate utf8mb4_unicode_ci`);
    connection = await mysql.createConnection({ ...ROOT_DATABASE, database: databaseName });
    await migrate(drizzle(connection), { migrationsFolder: through0049 });
    const [before] = await connection.query<mysql.RowDataPacket[]>(`
      select count(*) as value from information_schema.statistics where table_schema=database()
        and table_name='research_eval_runs' and index_name='research_eval_runs_created_at_idx'
    `);
    assert.equal(Number(before[0]?.value), 0, "0049 基线不能提前包含 0050 索引");

    await migrate(drizzle(connection), { migrationsFolder: migrationsDirectory });
    const [shape] = await connection.query<mysql.RowDataPacket[]>(`
      select
        (select count(*) from information_schema.statistics where table_schema=database()
          and table_name='research_eval_runs' and index_name='research_eval_runs_created_at_idx'
          and column_name='created_at' and seq_in_index=1) as index_count,
        (select count(*) from information_schema.tables where table_schema=database()
          and table_name<>'__drizzle_migrations') as application_table_count,
        (select count(*) from __drizzle_migrations) as migration_count
    `);
    assert.deepEqual({
      indexes: Number(shape[0]?.index_count),
      applicationTables: Number(shape[0]?.application_table_count),
      migrations: Number(shape[0]?.migration_count)
    }, { indexes: 1, applicationTables: 106, migrations: 62 });
  } finally {
    if (connection) await connection.end().catch(() => undefined);
    await root.query(`drop database if exists \`${databaseName}\``);
    await root.end();
    await rm(through0049, { recursive: true, force: true });
  }
});
