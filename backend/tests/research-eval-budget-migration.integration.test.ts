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

async function legacyMigrationFolder() {
  const destination = await mkdtemp(join(tmpdir(), "subject-agent-eval-0044-"));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < "0045_");
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 44);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

async function seedLegacyReservation(connection: mysql.Connection, input: {
  terminal?: boolean;
  usedNearBudget?: boolean;
  settledInputOverage?: boolean;
} = {}) {
  const runId = 9_100;
  const runPublicId = randomUUID();
  const runCaseId = 9_101;
  const modelCallId = 9_102;
  await connection.query("set foreign_key_checks=0");
  await connection.query(`
    insert into research_eval_runs (
      id, public_id, project_id, dataset_id, dataset_hash, status, phase, version,
      request_key, request_hash, candidate_model_alias, judge_model_alias,
      processing_policy_version, version_bundle_hash, fixture_bundle_hash, source_commit,
      migration_head, runtime_image_digest, confirmed_by, candidate_confirmed_at,
      judge_confirmed_at, max_candidate_calls, max_judge_calls, max_input_tokens,
      max_output_tokens, max_cost_micros, max_wall_time_ms, used_candidate_calls,
      used_judge_calls, used_input_tokens, used_output_tokens, used_cost_micros,
      active_wall_time_ms, lease_owner, lease_expires_at, heartbeat_at, created_by,
      started_at, completed_at
    ) values (
      ?, ?, 1, 1, ?, ?, 'candidate', 1,
      ?, ?, 'migration-candidate', 'migration-judge',
      'migration-preflight.v1', ?, ?, ?,
      '0044_academic_workshop_details', ?, 1, now(),
      now(), 2, 2, 100, 100, 1000, 60000, 0,
      0, ?, 0, 0, 0, ?, ?, now(), 1,
      now(), ?
    )
  `, [
    runId, runPublicId, "a".repeat(64), input.terminal ? "failed" : "running",
    `migration-${randomUUID()}`, "b".repeat(64), "c".repeat(64), "d".repeat(64),
    "e".repeat(40), `sha256:${"f".repeat(64)}`,
    input.usedNearBudget ? 95 : 0,
    input.terminal ? null : "migration-worker",
    input.terminal ? null : new Date(Date.now() + 600_000),
    input.terminal ? new Date() : null
  ]);
  await connection.query(`
    insert into research_eval_run_cases (
      id, public_id, project_id, dataset_id, eval_run_id, eval_case_id, status,
      version, attempt, max_attempts, definition_hash, started_at
    ) values (?, ?, 1, 1, ?, 1, 'running', 1, 1, 2, ?, now())
  `, [runCaseId, randomUUID(), runId, "1".repeat(64)]);
  await connection.query(`
    insert into research_eval_model_calls (
      id, public_id, project_id, eval_run_id, run_case_id, call_kind, call_no,
      status, model_alias, model_version, provider_alias, prompt_version,
      schema_version, input_hash, started_at
    ) values (?, ?, 1, ?, ?, 'candidate', 1, 'running', 'migration-candidate',
      'migration-v1', 'local-no-egress', 'migration.v1', 'receipt.v1', ?, now())
  `, [modelCallId, randomUUID(), runId, runCaseId, "2".repeat(64)]);
  await connection.query(`
    insert into research_eval_budget_reservations (
      public_id, project_id, eval_run_id, run_case_id, model_call_id, status,
      reserved_input_tokens, reserved_output_tokens, reserved_cost_micros,
      actual_input_tokens, actual_output_tokens, actual_cost_micros, request_hash, settled_at
    ) values (?, 1, ?, ?, ?, ?, 10, 20, 100, ?, ?, ?, ?, ?)
  `, [
    randomUUID(), runId, runCaseId, modelCallId,
    input.settledInputOverage ? "settled" : "reserved",
    input.settledInputOverage ? 11 : null,
    input.settledInputOverage ? 20 : null,
    input.settledInputOverage ? 100 : null,
    "3".repeat(64),
    input.settledInputOverage ? new Date() : null
  ]);
  await connection.query("set foreign_key_checks=1");
  await connection.query(`
    insert into audit_logs (
      actor_id, actor_role, action, target_type, target_id, before_value,
      after_value, outcome
    ) values (1, 'user', 'research_eval.create', 'research_eval_run', ?, null, ?, 'success')
  `, [runPublicId, JSON.stringify({ datasetKind: "seed", externalProcessing: false })]);
  return { runId, runPublicId };
}

async function insertLegacyRunFromTemplate(connection: mysql.Connection, input: {
  id: number;
  publicId: string;
  templateRunId: number;
  status: "queued" | "failed";
}) {
  await connection.query(`
    insert into research_eval_runs (
      id, public_id, project_id, dataset_id, dataset_hash, status, phase, version,
      request_key, request_hash, candidate_model_alias, judge_model_alias,
      processing_policy_version, version_bundle_hash, fixture_bundle_hash, source_commit,
      migration_head, runtime_image_digest, confirmed_by, candidate_confirmed_at,
      judge_confirmed_at, max_candidate_calls, max_judge_calls, max_input_tokens,
      max_output_tokens, max_cost_micros, max_wall_time_ms, used_candidate_calls,
      used_judge_calls, used_input_tokens, used_output_tokens, used_cost_micros,
      active_wall_time_ms, lease_owner, lease_expires_at, heartbeat_at, created_by,
      started_at, completed_at
    )
    select ?, ?, project_id, dataset_id, dataset_hash, ?, 'prepare', 1,
      ?, request_hash, candidate_model_alias, judge_model_alias,
      processing_policy_version, version_bundle_hash, fixture_bundle_hash, source_commit,
      migration_head, runtime_image_digest, confirmed_by, candidate_confirmed_at,
      judge_confirmed_at, max_candidate_calls, max_judge_calls, max_input_tokens,
      max_output_tokens, max_cost_micros, max_wall_time_ms, 0,
      0, 0, 0, 0,
      0, null, null, null, created_by,
      null, case when ?='failed' then now() else null end
    from research_eval_runs where id=?
  `, [input.id, input.publicId, input.status, `migration-${randomUUID()}`, input.status, input.templateRunId]);
}

async function insertRunOriginAudit(connection: mysql.Connection, input: {
  childPublicId: string;
  parentPublicId?: string;
}) {
  await connection.query(`
    insert into audit_logs (
      actor_id, actor_role, action, target_type, target_id, before_value,
      after_value, outcome
    ) values (1, 'user', ?, 'research_eval_run', ?, null, ?, 'success')
  `, [
    input.parentPublicId ? "research_eval.retry" : "research_eval.create",
    input.childPublicId,
    JSON.stringify(input.parentPublicId
      ? { datasetKind: "seed", externalProcessing: false, retryOf: input.parentPublicId }
      : { datasetKind: "seed", externalProcessing: false })
  ]);
}

async function seedLegacyRetryLineage(connection: mysql.Connection, templateRunId: number, input: {
  duplicateChildAudit?: boolean;
  siblingChild?: boolean;
  missingChildOrigin?: boolean;
  parentStillRunning?: boolean;
  crossDataset?: boolean;
} = {}) {
  const parent = { id: 9_200, publicId: randomUUID() };
  const child = { id: 9_201, publicId: randomUUID() };
  const grandchild = { id: 9_202, publicId: randomUUID() };
  const sibling = { id: 9_203, publicId: randomUUID() };
  await connection.query("set foreign_key_checks=0");
  await insertLegacyRunFromTemplate(connection, {
    ...parent,
    templateRunId,
    status: input.parentStillRunning ? "queued" : "failed"
  });
  await insertLegacyRunFromTemplate(connection, { ...child, templateRunId, status: "failed" });
  await insertLegacyRunFromTemplate(connection, { ...grandchild, templateRunId, status: "queued" });
  if (input.siblingChild) {
    await insertLegacyRunFromTemplate(connection, { ...sibling, templateRunId, status: "queued" });
  }
  if (input.crossDataset) {
    await connection.query(
      "update research_eval_runs set dataset_id=dataset_id+100, dataset_hash=? where id=?",
      ["9".repeat(64), child.id]
    );
  }
  await connection.query("set foreign_key_checks=1");
  await insertRunOriginAudit(connection, { childPublicId: parent.publicId });
  if (!input.missingChildOrigin) {
    await insertRunOriginAudit(connection, { childPublicId: child.publicId, parentPublicId: parent.publicId });
  }
  await insertRunOriginAudit(connection, { childPublicId: grandchild.publicId, parentPublicId: child.publicId });
  if (input.siblingChild) {
    await insertRunOriginAudit(connection, { childPublicId: sibling.publicId, parentPublicId: parent.publicId });
  }
  if (input.duplicateChildAudit) {
    await insertRunOriginAudit(connection, { childPublicId: child.publicId, parentPublicId: parent.publicId });
  }
  return { parent, child, grandchild, sibling: input.siblingChild ? sibling : null };
}

test("0044→0046 迁移回填在途预算与 retry lineage，预算及血缘异常均在各自首个永久 ALTER 前失败", { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "预算迁移测试只能运行在隔离 MySQL");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const legacyFolder = await legacyMigrationFolder();
  const databases = [
    `eval_budget_upgrade_${randomUUID().replaceAll("-", "")}`,
    `eval_budget_terminal_${randomUUID().replaceAll("-", "")}`,
    `eval_budget_overuse_${randomUUID().replaceAll("-", "")}`,
    `eval_budget_settled_${randomUUID().replaceAll("-", "")}`,
    `eval_retry_missing_origin_${randomUUID().replaceAll("-", "")}`,
    `eval_retry_duplicate_child_${randomUUID().replaceAll("-", "")}`,
    `eval_retry_sibling_${randomUUID().replaceAll("-", "")}`,
    `eval_retry_parent_running_${randomUUID().replaceAll("-", "")}`,
    `eval_retry_cross_dataset_${randomUUID().replaceAll("-", "")}`
  ];
  let upgrade: mysql.Connection | null = null;
  try {
    for (const databaseName of databases) {
      await root.query(`create database \`${databaseName}\` character set utf8mb4 collate utf8mb4_unicode_ci`);
      const connection = await mysql.createConnection({ ...ROOT_DATABASE, database: databaseName });
      await migrate(drizzle(connection), { migrationsFolder: legacyFolder });
      await connection.end();
    }

    upgrade = await mysql.createConnection({ ...ROOT_DATABASE, database: databases[0] });
    const { runId } = await seedLegacyReservation(upgrade);
    const lineage = await seedLegacyRetryLineage(upgrade, runId);
    await migrate(drizzle(upgrade), { migrationsFolder: migrationsDirectory });
    const [rows] = await upgrade.query<mysql.RowDataPacket[]>(
      "select reserved_candidate_calls, reserved_judge_calls, reserved_input_tokens, reserved_output_tokens, reserved_cost_micros from research_eval_runs where id=?",
      [runId]
    );
    assert.deepEqual({
      candidate: Number(rows[0]?.reserved_candidate_calls),
      judge: Number(rows[0]?.reserved_judge_calls),
      input: Number(rows[0]?.reserved_input_tokens),
      output: Number(rows[0]?.reserved_output_tokens),
      cost: Number(rows[0]?.reserved_cost_micros)
    }, { candidate: 1, judge: 0, input: 10, output: 20, cost: 100 });
    const [constraints] = await upgrade.query<mysql.RowDataPacket[]>(
      "select count(*) as count from information_schema.table_constraints where table_schema=database() and constraint_name in ('research_eval_budget_reservations_actual_lte_reserved_chk','research_eval_runs_reserved_budget_chk')"
    );
    assert.equal(Number(constraints[0]?.count), 2);
    const [retryLineage] = await upgrade.query<mysql.RowDataPacket[]>(
      "select (select count(*) from information_schema.columns where table_schema=database() and table_name='research_eval_runs' and column_name='retry_of_run_id') + (select count(*) from information_schema.statistics where table_schema=database() and table_name='research_eval_runs' and index_name='research_eval_runs_retry_of_uidx' and non_unique=0) + (select count(*) from information_schema.referential_constraints where constraint_schema=database() and constraint_name='research_eval_runs_retry_of_fk') + (select count(*) from information_schema.triggers where trigger_schema=database() and event_object_table='research_eval_runs' and trigger_name in ('research_eval_runs_retry_of_insert_trg','research_eval_runs_retry_of_update_trg')) as count"
    );
    assert.equal(Number(retryLineage[0]?.count), 5);
    const [lineageRows] = await upgrade.query<mysql.RowDataPacket[]>(
      "select id,retry_of_run_id from research_eval_runs where id in (?,?,?) order by id",
      [lineage.parent.id, lineage.child.id, lineage.grandchild.id]
    );
    assert.deepEqual(lineageRows.map((row) => [Number(row.id), row.retry_of_run_id == null ? null : Number(row.retry_of_run_id)]), [
      [lineage.parent.id, null],
      [lineage.child.id, lineage.parent.id],
      [lineage.grandchild.id, lineage.child.id]
    ]);
    const [retryFkColumns] = await upgrade.query<mysql.RowDataPacket[]>(
      "select column_name as columnName,referenced_column_name as referencedColumnName from information_schema.key_column_usage where table_schema=database() and constraint_name='research_eval_runs_retry_of_fk' order by ordinal_position"
    );
    assert.deepEqual(retryFkColumns.map((row) => [row.columnName, row.referencedColumnName]), [
      ["project_id", "project_id"],
      ["dataset_id", "dataset_id"],
      ["retry_of_run_id", "id"]
    ]);
    await assert.rejects(
      upgrade.query("update research_eval_runs set retry_of_run_id=? where id=?", [lineage.child.id, lineage.child.id]),
      "retry 不得自指或指向后继"
    );
    await assert.rejects(
      upgrade.query("update research_eval_runs set retry_of_run_id=null where id=?", [lineage.child.id]),
      "已冻结的 retry lineage 不得解绑或改挂"
    );
    await assert.rejects(
      upgrade.query("update research_eval_runs set status='queued',completed_at=null where id=?", [lineage.parent.id]),
      "已有直接子重试的父运行不得回退为非终态"
    );
    await assert.rejects(
      upgrade.query("update research_eval_runs set retry_of_run_id=? where id=?", [lineage.parent.id, lineage.grandchild.id]),
      "同一父运行不得产生第二个直接子重试"
    );
    await upgrade.end();
    upgrade = null;

    const invalidFixtures = [
      { database: databases[1]!, input: { terminal: true }, label: "终态仍有 outstanding", budgetPreflight: true },
      { database: databases[2]!, input: { usedNearBudget: true }, label: "used + reserved 超过上限", budgetPreflight: true },
      { database: databases[3]!, input: { settledInputOverage: true }, label: "settled actual token 超过预留", budgetPreflight: true },
      { database: databases[4]!, input: {}, lineage: { missingChildOrigin: true }, label: "retry 子运行缺少原点审计" },
      { database: databases[5]!, input: {}, lineage: { duplicateChildAudit: true }, label: "同一子运行存在重复 retry 审计" },
      { database: databases[6]!, input: {}, lineage: { siblingChild: true }, label: "同一父运行存在两个直接子重试" },
      { database: databases[7]!, input: {}, lineage: { parentStillRunning: true }, label: "非终态父运行产生 retry" },
      { database: databases[8]!, input: {}, lineage: { crossDataset: true }, label: "retry 跨越数据集" }
    ];
    for (const fixture of invalidFixtures) {
      const invalid = await mysql.createConnection({ ...ROOT_DATABASE, database: fixture.database });
      try {
        const seeded = await seedLegacyReservation(invalid, fixture.input);
        if (fixture.lineage) await seedLegacyRetryLineage(invalid, seeded.runId, fixture.lineage);
        await assert.rejects(migrate(drizzle(invalid), { migrationsFolder: migrationsDirectory }), fixture.label);
        const [retryColumn] = await invalid.query<mysql.RowDataPacket[]>(
          "select count(*) as count from information_schema.columns where table_schema=database() and table_name='research_eval_runs' and column_name='retry_of_run_id'"
        );
        assert.equal(Number(retryColumn[0]?.count), 0, `${fixture.label} 必须在 0046 第一条永久 ALTER 前 fail closed`);
        if (fixture.budgetPreflight) {
          const [reservedColumns] = await invalid.query<mysql.RowDataPacket[]>(
            "select count(*) as count from information_schema.columns where table_schema=database() and table_name='research_eval_runs' and column_name like 'reserved_%'"
          );
          assert.equal(Number(reservedColumns[0]?.count), 0, `${fixture.label} 必须在 0045 第一条永久 ALTER 前 fail closed`);
        }
      } finally {
        await invalid.end();
      }
    }
  } finally {
    if (upgrade) await upgrade.end().catch(() => undefined);
    for (const databaseName of databases) await root.query(`drop database if exists \`${databaseName}\``);
    await root.end();
    await rm(legacyFolder, { recursive: true, force: true });
  }
});
