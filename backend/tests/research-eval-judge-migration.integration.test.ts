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

async function migrationFolderThrough0046() {
  const destination = await mkdtemp(join(tmpdir(), "subject-agent-eval-0046-"));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < "0047_");
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 46);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

async function insertLegacyModelCall(connection: mysql.Connection, input: {
  id: number;
  callKind: "candidate" | "judge_ab" | "judge_ba";
  status: "pending" | "failed" | "succeeded";
}) {
  const judge = input.callKind !== "candidate";
  await connection.query("set foreign_key_checks=0");
  await connection.query(`
    insert into research_eval_model_calls (
      id, public_id, project_id, eval_run_id, run_case_id, call_kind, call_no,
      status, model_alias, model_version, provider_alias, prompt_version,
      schema_version, input_hash, order_hash, rubric_hash, completed_at
    ) values (?, ?, 9100, 9101, ?, ?, 1, ?, 'migration-model', 'migration-v1',
      'local-no-egress', 'migration.v1', 'judge-output.v1', ?, ?, ?, ?)
  `, [
    input.id,
    randomUUID(),
    input.id,
    input.callKind,
    input.status,
    "a".repeat(64),
    judge ? "b".repeat(64) : null,
    judge ? "c".repeat(64) : null,
    input.status === "pending" ? null : new Date()
  ]);
  await connection.query("set foreign_key_checks=1");
}

async function insertCurrentModelCall(connection: mysql.Connection, input: {
  id: number;
  callKind: "candidate" | "judge_ab" | "judge_ba";
  status: "pending" | "failed" | "succeeded";
  positionDecision?: "first" | "second" | "tie" | "uncertain" | null;
  outputHash?: string | null;
}) {
  const judge = input.callKind !== "candidate";
  await connection.query("set foreign_key_checks=0");
  try {
    await connection.query(`
      insert into research_eval_model_calls (
        id, public_id, project_id, eval_run_id, run_case_id, call_kind, call_no,
        status, model_alias, model_version, provider_alias, prompt_version,
        schema_version, input_hash, order_hash, rubric_hash, position_decision,
        output_hash, completed_at
      ) values (?, ?, 9200, 9201, ?, ?, 1, ?, 'migration-model', 'migration-v1',
        'local-no-egress', 'migration.v1', 'judge-output.v1', ?, ?, ?, ?, ?, ?)
    `, [
      input.id,
      randomUUID(),
      input.id,
      input.callKind,
      input.status,
      "d".repeat(64),
      judge ? "e".repeat(64) : null,
      judge ? "f".repeat(64) : null,
      input.positionDecision ?? null,
      input.outputHash ?? null,
      input.status === "pending" ? null : new Date()
    ]);
  } finally {
    await connection.query("set foreign_key_checks=1");
  }
}

test("fresh/current 与 0046→0047+ 固化零外发 Judge 输出账本，非法成功 Judge 历史在首个永久 DDL 前 fail closed", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Judge 迁移测试只能运行在隔离 MySQL");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const through0046 = await migrationFolderThrough0046();
  const databases = {
    fresh: `eval_judge_fresh_${randomUUID().replaceAll("-", "")}`,
    upgrade: `eval_judge_upgrade_${randomUUID().replaceAll("-", "")}`,
    invalid: `eval_judge_invalid_${randomUUID().replaceAll("-", "")}`
  };
  let fresh: mysql.Connection | null = null;
  let upgrade: mysql.Connection | null = null;
  let invalid: mysql.Connection | null = null;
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
          and ((column_name='position_decision' and column_type="enum('first','second','tie','uncertain')")
            or (column_name='output_hash' and column_type='varchar(64)'))) as column_count,
        (select count(*) from information_schema.table_constraints where table_schema=database()
          and table_name='research_eval_model_calls'
          and constraint_name='research_eval_model_calls_result_chk') as constraint_count,
        (select count(*) from information_schema.tables where table_schema=database()
          and table_name<>'__drizzle_migrations') as application_table_count,
        (select count(*) from __drizzle_migrations) as migration_count
    `);
    assert.deepEqual({
      columns: Number(freshShape[0]?.column_count),
      constraints: Number(freshShape[0]?.constraint_count),
      applicationTables: Number(freshShape[0]?.application_table_count),
      migrations: Number(freshShape[0]?.migration_count)
    }, { columns: 2, constraints: 1, applicationTables: 106, migrations: 62 });
    await fresh.end();
    fresh = null;

    upgrade = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.upgrade });
    await migrate(drizzle(upgrade), { migrationsFolder: through0046 });
    await insertLegacyModelCall(upgrade, { id: 9_300, callKind: "candidate", status: "succeeded" });
    await insertLegacyModelCall(upgrade, { id: 9_301, callKind: "candidate", status: "pending" });
    await insertLegacyModelCall(upgrade, { id: 9_302, callKind: "judge_ab", status: "failed" });
    await migrate(drizzle(upgrade), { migrationsFolder: migrationsDirectory });
    const [upgradedRows] = await upgrade.query<mysql.RowDataPacket[]>(
      "select id,position_decision,output_hash from research_eval_model_calls where id in (9300,9301,9302) order by id"
    );
    assert.deepEqual(upgradedRows.map((row) => [Number(row.id), row.position_decision, row.output_hash]), [
      [9_300, null, null],
      [9_301, null, null],
      [9_302, null, null]
    ]);
    const [pairColumns] = await upgrade.query<mysql.RowDataPacket[]>(`
      select column_name as columnName from information_schema.columns where table_schema=database()
        and table_name='research_eval_judge_pairs'
        and column_name in ('outcome','result_hash','position_decision','output_hash')
      order by column_name
    `);
    assert.deepEqual(pairColumns.map((row) => row.columnName), ["outcome", "result_hash"], "pair 汇总继续复用 outcome/result_hash，不复制单次调用字段");

    await insertCurrentModelCall(upgrade, {
      id: 9_303, callKind: "candidate", status: "succeeded", outputHash: "1".repeat(64)
    });
    await insertCurrentModelCall(upgrade, {
      id: 9_310, callKind: "candidate", status: "succeeded"
    });
    await insertCurrentModelCall(upgrade, {
      id: 9_304, callKind: "judge_ab", status: "succeeded", positionDecision: "first", outputHash: "2".repeat(64)
    });
    await insertCurrentModelCall(upgrade, {
      id: 9_305, callKind: "judge_ba", status: "succeeded", positionDecision: "uncertain", outputHash: "3".repeat(64)
    });
    await assert.rejects(
      insertCurrentModelCall(upgrade, { id: 9_306, callKind: "judge_ab", status: "succeeded", outputHash: "4".repeat(64) }),
      "成功 Judge 调用必须写呈现位置决策"
    );
    await assert.rejects(
      insertCurrentModelCall(upgrade, {
        id: 9_307, callKind: "candidate", status: "succeeded", positionDecision: "tie", outputHash: "5".repeat(64)
      }),
      "candidate 调用不得冒充 Judge 决策"
    );
    await assert.rejects(
      insertCurrentModelCall(upgrade, { id: 9_308, callKind: "judge_ab", status: "failed", outputHash: "6".repeat(64) }),
      "失败调用不得保存伪成功输出"
    );
    await assert.rejects(
      insertCurrentModelCall(upgrade, {
        id: 9_309, callKind: "judge_ab", status: "succeeded", positionDecision: "second", outputHash: "not-a-hash"
      }),
      "输出 hash 必须是小写 sha256"
    );
    await upgrade.end();
    upgrade = null;

    invalid = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.invalid });
    await migrate(drizzle(invalid), { migrationsFolder: through0046 });
    await insertLegacyModelCall(invalid, { id: 9_401, callKind: "judge_ab", status: "succeeded" });
    await assert.rejects(
      migrate(drizzle(invalid), { migrationsFolder: migrationsDirectory }),
      "无法重建真实输出 hash/决策的 succeeded 历史必须拒绝静默升级"
    );
    const [invalidShape] = await invalid.query<mysql.RowDataPacket[]>(`
      select
        (select count(*) from information_schema.columns where table_schema=database()
          and table_name='research_eval_model_calls'
          and column_name in ('position_decision','output_hash')) as column_count,
        (select count(*) from information_schema.table_constraints where table_schema=database()
          and constraint_name='research_eval_model_calls_result_chk') as constraint_count,
        (select count(*) from __drizzle_migrations) as migration_count
    `);
    assert.deepEqual({
      columns: Number(invalidShape[0]?.column_count),
      constraints: Number(invalidShape[0]?.constraint_count),
      migrations: Number(invalidShape[0]?.migration_count)
    }, { columns: 0, constraints: 0, migrations: 47 }, "非法历史必须在 0047 第一条永久 ALTER 前 fail closed");
    await invalid.end();
    invalid = null;
  } finally {
    if (fresh) await fresh.end().catch(() => undefined);
    if (upgrade) await upgrade.end().catch(() => undefined);
    if (invalid) await invalid.end().catch(() => undefined);
    for (const databaseName of Object.values(databases)) {
      await root.query(`drop database if exists \`${databaseName}\``);
    }
    await root.end();
    await rm(through0046, { recursive: true, force: true });
  }
});
