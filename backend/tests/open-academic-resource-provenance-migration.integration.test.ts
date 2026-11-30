import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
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

async function migrationFolderThrough(lastIndex: 51 | 52) {
  const destination = await mkdtemp(join(tmpdir(), `subject-agent-openalex-${lastIndex}-`));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && Number(name.slice(0, 4)) <= lastIndex);
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= lastIndex);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

test("0052 OpenAlex 来源血缘在全新库为62条迁移，0051→0052专项升级仍为53条", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "0052迁移测试只能运行在隔离 MySQL");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const through0051 = await migrationFolderThrough(51);
  const through0052 = await migrationFolderThrough(52);
  const databases = {
    fresh: `openalex_fresh_${randomUUID().replaceAll("-", "")}`,
    upgrade: `openalex_upgrade_${randomUUID().replaceAll("-", "")}`
  };
  let fresh: mysql.Connection | null = null;
  let upgrade: mysql.Connection | null = null;
  try {
    for (const databaseName of Object.values(databases)) {
      await root.query(`create database \`${databaseName}\` character set utf8mb4 collate utf8mb4_unicode_ci`);
    }
    fresh = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.fresh });
    await migrate(drizzle(fresh), { migrationsFolder: migrationsDirectory });
    const [freshShape] = await fresh.query<mysql.RowDataPacket[]>(`
      select
        (select count(*) from information_schema.columns where table_schema=database()
          and table_name='resources' and column_name in ('external_provider','external_record_id','external_snapshot_hash','external_retrieved_at')) as column_count,
        (select count(distinct index_name) from information_schema.statistics where table_schema=database()
          and table_name='resources' and index_name='resources_external_identity_uidx' and non_unique=0) as index_count,
        (select count(*) from __drizzle_migrations) as migration_count
    `);
    assert.deepEqual({
      columns: Number(freshShape[0]?.column_count),
      indexes: Number(freshShape[0]?.index_count),
      migrations: Number(freshShape[0]?.migration_count)
    }, { columns: 4, indexes: 1, migrations: 62 });
    await fresh.end();
    fresh = null;

    upgrade = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.upgrade });
    await migrate(drizzle(upgrade), { migrationsFolder: through0051 });
    const [before] = await upgrade.query<mysql.RowDataPacket[]>(`
      select count(*) as value from information_schema.columns where table_schema=database()
        and table_name='resources' and column_name in ('external_provider','external_record_id','external_snapshot_hash','external_retrieved_at')
    `);
    assert.equal(Number(before[0]?.value), 0, "0051 基线不能提前包含 OpenAlex 来源列");
    await migrate(drizzle(upgrade), { migrationsFolder: through0052 });
    const [after] = await upgrade.query<mysql.RowDataPacket[]>("select count(*) as value from __drizzle_migrations");
    assert.equal(Number(after[0]?.value), 53, "0051→0052 升级后迁移账本必须为53");
    await upgrade.end();
    upgrade = null;
  } finally {
    if (fresh) await fresh.end().catch(() => undefined);
    if (upgrade) await upgrade.end().catch(() => undefined);
    for (const databaseName of Object.values(databases)) {
      await root.query(`drop database if exists \`${databaseName}\``);
    }
    await root.end();
    await rm(through0051, { recursive: true, force: true });
    await rm(through0052, { recursive: true, force: true });
  }
});
