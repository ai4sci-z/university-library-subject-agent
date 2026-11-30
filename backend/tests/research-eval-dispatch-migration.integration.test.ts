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

async function migrationFolderThrough0047() {
  const destination = await mkdtemp(join(tmpdir(), "subject-agent-eval-0047-"));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < "0048_");
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 47);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

async function insertLegacyCall(connection: mysql.Connection, id: number) {
  await connection.query("set foreign_key_checks=0");
  try {
    await connection.query(`
      insert into research_eval_model_calls (
        id, public_id, project_id, eval_run_id, run_case_id, call_kind, call_no,
        status, model_alias, model_version, provider_alias, prompt_version,
        schema_version, input_hash, started_at
      ) values (?, ?, 9500, 9501, ?, 'candidate', 1, 'running',
        'legacy-candidate', 'legacy-v1', 'local-zero-external', 'legacy.v1',
        'legacy-receipt.v1', ?, now())
    `, [id, randomUUID(), id, "a".repeat(64)]);
  } finally {
    await connection.query("set foreign_key_checks=1");
  }
}

test("fresh/0047→0048 固化一次性外发许可与悲观用量来源，旧零外发行安全升级", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "dispatch 迁移测试只能运行在隔离 MySQL");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const through0047 = await migrationFolderThrough0047();
  const databases = {
    fresh: `eval_dispatch_fresh_${randomUUID().replaceAll("-", "")}`,
    upgrade: `eval_dispatch_upgrade_${randomUUID().replaceAll("-", "")}`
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
          and table_name='research_eval_model_calls'
          and column_name in ('dispatch_state','dispatch_nonce','provider_request_key','dispatch_owner',
            'dispatch_started_at','reconciliation_hash','reconciled_at','usage_source')) as column_count,
        (select count(*) from information_schema.table_constraints where table_schema=database()
          and table_name='research_eval_model_calls'
          and constraint_name='research_eval_model_calls_dispatch_chk') as constraint_count,
        (select count(*) from information_schema.tables where table_schema=database()
          and table_name<>'__drizzle_migrations') as application_table_count,
        (select count(*) from __drizzle_migrations) as migration_count
    `);
    assert.deepEqual({
      columns: Number(freshShape[0]?.column_count),
      constraints: Number(freshShape[0]?.constraint_count),
      applicationTables: Number(freshShape[0]?.application_table_count),
      migrations: Number(freshShape[0]?.migration_count)
    }, { columns: 8, constraints: 1, applicationTables: 106, migrations: 62 });
    await fresh.end();
    fresh = null;

    upgrade = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.upgrade });
    await migrate(drizzle(upgrade), { migrationsFolder: through0047 });
    await insertLegacyCall(upgrade, 9_501);
    await migrate(drizzle(upgrade), { migrationsFolder: migrationsDirectory });
    const [rows] = await upgrade.query<mysql.RowDataPacket[]>(`
      select dispatch_state as dispatchState,usage_source as usageSource,dispatch_nonce as dispatchNonce,
        provider_request_key as providerRequestKey,reconciliation_hash as reconciliationHash
      from research_eval_model_calls where id=9501
    `);
    assert.deepEqual(rows.map((row) => ({
      dispatchState: row.dispatchState,
      usageSource: row.usageSource,
      dispatchNonce: row.dispatchNonce,
      providerRequestKey: row.providerRequestKey,
      reconciliationHash: row.reconciliationHash
    })), [{
      dispatchState: "none", usageSource: "none", dispatchNonce: null,
      providerRequestKey: null, reconciliationHash: null
    }]);
    await assert.rejects(upgrade.query(`
      update research_eval_model_calls set dispatch_state='armed' where id=9501
    `), "armed 状态缺 nonce/key/owner/time 必须由数据库拒绝");
    await assert.rejects(upgrade.query(`
      update research_eval_model_calls set dispatch_state='unknown',usage_source='pessimistic' where id=9501
    `), "running 调用不得伪造未知外发终态");
    await upgrade.end();
    upgrade = null;
  } finally {
    if (fresh) await fresh.end().catch(() => undefined);
    if (upgrade) await upgrade.end().catch(() => undefined);
    for (const databaseName of Object.values(databases)) {
      await root.query(`drop database if exists \`${databaseName}\``);
    }
    await root.end();
    await rm(through0047, { recursive: true, force: true });
  }
});
