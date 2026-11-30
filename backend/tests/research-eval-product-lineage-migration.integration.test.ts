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

async function migrationFolderThrough0048() {
  const destination = await mkdtemp(join(tmpdir(), "subject-agent-eval-0048-"));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < "0049_");
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 48);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

test("fresh/current 与 0048→0049 在既有 case trace 上冻结完整产品血缘且兼容 Agent binding", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "产品血缘迁移测试只能运行在隔离 MySQL");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const through0048 = await migrationFolderThrough0048();
  const databases = {
    fresh: `eval_lineage_fresh_${randomUUID().replaceAll("-", "")}`,
    upgrade: `eval_lineage_upgrade_${randomUUID().replaceAll("-", "")}`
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
          and table_name='research_eval_case_traces'
          and column_name in ('trace_scope','lineage_contract_version','lineage_manifest_hash','lineage_source_count',
            'lineage_claim_count','lineage_evidence_count','lineage_artifact_count')) as column_count,
        (select count(*) from information_schema.table_constraints where table_schema=database()
          and table_name='research_eval_case_traces'
          and constraint_name='research_eval_case_traces_lineage_chk') as constraint_count,
        (select count(*) from information_schema.tables where table_schema=database()
          and table_name<>'__drizzle_migrations') as application_table_count,
        (select count(*) from __drizzle_migrations) as migration_count
    `);
    assert.deepEqual({
      columns: Number(freshShape[0]?.column_count),
      constraints: Number(freshShape[0]?.constraint_count),
      applicationTables: Number(freshShape[0]?.application_table_count),
      migrations: Number(freshShape[0]?.migration_count)
    }, { columns: 7, constraints: 1, applicationTables: 106, migrations: 62 });
    await fresh.end();
    fresh = null;

    upgrade = await mysql.createConnection({ ...ROOT_DATABASE, database: databases.upgrade });
    await migrate(drizzle(upgrade), { migrationsFolder: through0048 });
    await upgrade.query("set foreign_key_checks=0");
    await upgrade.query(`
      insert into research_eval_case_traces (
        id,project_id,eval_run_id,run_case_id,agent_run_id,binding_version,binding_hash,verified_at
      ) values (9490,9491,9492,9493,9494,2,?,now())
    `, ["a".repeat(64)]);
    await upgrade.query("set foreign_key_checks=1");
    await migrate(drizzle(upgrade), { migrationsFolder: migrationsDirectory });
    const [legacyRows] = await upgrade.query<mysql.RowDataPacket[]>(`
      select trace_scope as traceScope,lineage_contract_version as contractVersion,
        lineage_manifest_hash as manifestHash,lineage_source_count as sourceCount,
        lineage_claim_count as claimCount,lineage_evidence_count as evidenceCount,
        lineage_artifact_count as artifactCount
      from research_eval_case_traces where id=9490
    `);
    assert.deepEqual(legacyRows.map((row) => ({ ...row })), [{
      traceScope: "agent_binding",
      contractVersion: null,
      manifestHash: null,
      sourceCount: null,
      claimCount: null,
      evidenceCount: null,
      artifactCount: null
    }], "升级前 Agent binding trace 必须保持原语义，不能伪造完整产品血缘");

    await assert.rejects(upgrade.query(`
      update research_eval_case_traces set trace_scope='product_lineage' where id=9490
    `), "完整产品血缘不能只改 scope 而缺少冻结 hash/计数");
    await assert.rejects(upgrade.query(`
      update research_eval_case_traces set
        trace_scope='product_lineage',lineage_contract_version='research-eval-product-lineage.v1',
        lineage_manifest_hash=?,lineage_source_count=null,lineage_claim_count=2,
        lineage_evidence_count=3,lineage_artifact_count=4 where id=9490
    `, ["b".repeat(64)]), "MySQL CHECK 的 UNKNOWN 不能放过 NULL 血缘计数");
    await assert.rejects(upgrade.query(`
      update research_eval_case_traces set
        trace_scope='product_lineage',lineage_contract_version='research-eval-product-lineage.v0',
        lineage_manifest_hash=?,lineage_source_count=1,lineage_claim_count=2,
        lineage_evidence_count=3,lineage_artifact_count=4 where id=9490
    `, ["b".repeat(64)]), "不受支持的产品血缘合同版本必须在数据库层拒绝");
    await upgrade.query(`
      update research_eval_case_traces set
        trace_scope='product_lineage',lineage_contract_version='research-eval-product-lineage.v1',
        lineage_manifest_hash=?,lineage_source_count=1,lineage_claim_count=2,
        lineage_evidence_count=3,lineage_artifact_count=4 where id=9490
    `, ["b".repeat(64)]);
    await assert.rejects(upgrade.query(`
      update research_eval_case_traces set trace_scope='agent_binding' where id=9490
    `), "Agent binding scope 不得携带伪装的完整产品血缘字段");
    await upgrade.end();
    upgrade = null;
  } finally {
    if (fresh) await fresh.end().catch(() => undefined);
    if (upgrade) await upgrade.end().catch(() => undefined);
    for (const databaseName of Object.values(databases)) {
      await root.query(`drop database if exists \`${databaseName}\``);
    }
    await root.end();
    await rm(through0048, { recursive: true, force: true });
  }
});
