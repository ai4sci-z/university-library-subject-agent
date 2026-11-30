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
const migrationFile = join(migrationsDirectory, "0054_graph_update_tasks.sql");
const currentMigrationFile = join(migrationsDirectory, "0059_research_replan_generation_jobs.sql");

async function migrationFolderThrough0053() {
  const destination = await mkdtemp(join(tmpdir(), "subject-agent-graph-0053-"));
  await mkdir(join(destination, "meta"), { recursive: true });
  const files = (await readdir(migrationsDirectory)).filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < "0054_");
  await Promise.all(files.map((name) => copyFile(join(migrationsDirectory, name), join(destination, name))));
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 53);
  await writeFile(join(destination, "meta", "_journal.json"), `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  return destination;
}

async function releaseProbeSql(scriptName: string) {
  const script = await readFile(join(backendDirectory, "..", "deploy", scriptName), "utf8");
  const probe = script.match(/^graph_update_tasks_migration_artifact_count\(\) \{\n[\s\S]*?^\}/m)?.[0];
  assert.ok(probe, `${scriptName} must contain the 0054 probe`);
  // Execute only the extracted function with a stub; deployment entrypoints never run.
  const result = spawnSync("bash", ["-c", `set -euo pipefail
exec 3>&1
docker() { exit 99; }
compose() { printf '%s' "\${@: -1}" >&3; printf '0'; }
${probe}
graph_update_tasks_migration_artifact_count >/dev/null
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
  const shape = await scalar(connection, probeSql);
  if (shape !== 52) {
    const [checks] = await connection.query<mysql.RowDataPacket[]>(`select constraint_name,check_clause
      from information_schema.check_constraints where constraint_schema=database() and constraint_name like 'graph_update_%'`);
    const [defaults] = await connection.query<mysql.RowDataPacket[]>(`select table_name,column_name,column_type,column_default,extra
      from information_schema.columns where table_schema=database() and table_name in ('graph_update_tasks','graph_update_runs')
      and (column_default is not null or extra<>'')`);
    assert.fail(`0054 发布探针结构不完整 (${shape}/52): ${JSON.stringify({ checks, defaults })}`);
  }
  assert.equal(await scalar(connection, `select count(*) from information_schema.tables
    where table_schema=database() and table_name<>'__drizzle_migrations'`), 106);
  assert.equal(await scalar(connection, "select count(*) from information_schema.tables where table_schema=database()"), 107);
  const [ledger] = await connection.query<mysql.RowDataPacket[]>("select hash from __drizzle_migrations order by id");
  assert.equal(ledger.length, 62);
  // 0060/0061 add columns only; the 0059 structural probe remains at ledger position 60.
  assert.equal(ledger[59]?.hash, createHash("sha256").update(await readFile(currentMigrationFile)).digest("hex"));
}

async function assertTaskAndRunConstraints(connection: mysql.Connection) {
  await connection.query("insert into users (id,name,email) values (9540,'Migration fixture','migration-0054@example.test')");
  await connection.query(`insert into graph_update_tasks
    (id,name,mode,\`trigger\`,run_at,enabled,created_by,request_key,request_hash)
    values (1,'Manual','full','manual','2026-09-16 01:00:00.123',0,9540,?,?)`, [randomUUID(), "a".repeat(64)]);
  await connection.query(`insert into graph_update_tasks
    (id,name,mode,\`trigger\`,run_at,repeat_minutes,next_run_at,created_by,request_key,request_hash)
    values (2,'Scheduled','incremental','scheduled','2026-09-16 01:00:00.456',15,'2026-09-16 01:00:00.456',9540,?,?)`,
  [randomUUID(), "b".repeat(64)]);
  for (const sql of [
    "update graph_update_tasks set enabled=1 where id=1",
    "update graph_update_tasks set repeat_minutes=15 where id=1",
    "update graph_update_tasks set next_run_at=now(3) where id=1",
    "update graph_update_tasks set repeat_minutes=14 where id=2",
    "update graph_update_tasks set repeat_minutes=10081 where id=2",
    "update graph_update_tasks set request_hash='invalid' where id=1"
  ]) await assert.rejects(connection.query(sql), { code: "ER_CHECK_CONSTRAINT_VIOLATED" }, sql);
  await assert.rejects(connection.query("update graph_update_tasks set mode='unknown' where id=1"), { code: "WARN_DATA_TRUNCATED" });
  await assert.rejects(connection.query("update graph_update_tasks set created_by=9541 where id=1"), { code: "ER_NO_REFERENCED_ROW_2" });
  await assert.rejects(connection.query(`insert into graph_update_tasks
    (name,mode,\`trigger\`,run_at,enabled,created_by,request_key,request_hash)
    select name,mode,\`trigger\`,run_at,enabled,created_by,request_key,request_hash from graph_update_tasks where id=1`), { code: "ER_DUP_ENTRY" });

  await connection.query(`insert into graph_update_runs (id,task_id,requested_by,\`trigger\`,scheduled_for)
    values (1,1,9540,'manual','2026-09-16 01:00:00.123')`);
  const [defaults] = await connection.query<mysql.RowDataPacket[]>(`select status,attempts,retry_number,lease_owner,result,
    date_format(scheduled_for,'%f') micros from graph_update_runs where id=1`);
  assert.deepEqual({ ...defaults[0] }, { status: "queued", attempts: 0, retry_number: 0, lease_owner: null, result: null, micros: "123000" });
  for (const sql of [
    "update graph_update_runs set attempts=-1 where id=1",
    "update graph_update_runs set attempts=4 where id=1",
    "update graph_update_runs set retry_number=4 where id=1",
    "update graph_update_runs set `trigger`='retry' where id=1",
    "update graph_update_runs set retry_request_key='unbound' where id=1",
    "update graph_update_runs set status='running' where id=1",
    "update graph_update_runs set lease_owner='orphan' where id=1",
    "update graph_update_runs set status='failed' where id=1",
    "update graph_update_runs set result=cast('{}' as json) where id=1",
    "update graph_update_runs set status='succeeded',finished_at=now(3) where id=1"
  ]) await assert.rejects(connection.query(sql), { code: "ER_CHECK_CONSTRAINT_VIOLATED" }, sql);
  await assert.rejects(connection.query("update graph_update_runs set task_id=999 where id=1"), { code: "ER_NO_REFERENCED_ROW_2" });
  await assert.rejects(connection.query("update graph_update_runs set requested_by=999 where id=1"), { code: "ER_NO_REFERENCED_ROW_2" });
  await assert.rejects(connection.query(`insert into graph_update_runs (task_id,requested_by,\`trigger\`,scheduled_for)
    select task_id,requested_by,\`trigger\`,scheduled_for from graph_update_runs where id=1`), { code: "ER_DUP_ENTRY" });
  await connection.query(`update graph_update_runs set status='running',lease_owner=?,lease_expires_at=now(3),started_at=now(3),attempts=1 where id=1`, [randomUUID()]);
  await connection.query("update graph_update_runs set status='failed',lease_owner=null,lease_expires_at=null,finished_at=now(3),error_code='fixture' where id=1");
  await connection.query(`insert into graph_update_runs
    (id,task_id,requested_by,\`trigger\`,scheduled_for,retry_of_id,retry_number,retry_request_key)
    values (2,1,9540,'retry','2026-09-16 01:00:00.123',1,1,?)`, [randomUUID()]);
  await assert.rejects(connection.query(`insert into graph_update_runs
    (task_id,requested_by,\`trigger\`,scheduled_for,retry_of_id,retry_number,retry_request_key)
    values (1,9540,'retry','2026-09-16 01:00:00.123',1,2,?)`, [randomUUID()]), { code: "ER_DUP_ENTRY" });
  await assert.rejects(connection.query("update graph_update_runs set retry_of_id=999 where id=2"), { code: "ER_NO_REFERENCED_ROW_2" });
  for (const sql of ["delete from graph_update_tasks where id=1", "delete from users where id=9540", "delete from graph_update_runs where id=1"]) {
    await assert.rejects(connection.query(sql), { code: "ER_ROW_IS_REFERENCED_2" });
  }
  await connection.query(`update graph_update_runs set status='succeeded',finished_at=now(3),graph_version=1,result=cast('{}' as json) where id=2`);
}

async function assertProbeRejectsDrift(connection: mysql.Connection, probeSql: string, migrationSql: string) {
  const drift = async (change: string | string[], restore: string | string[]) => {
    for (const statement of typeof change === "string" ? [change] : change) {
      await connection.query(statement);
      const artifacts = await scalar(connection, probeSql);
      assert.ok(artifacts > 0 && artifacts < 52, `${statement}: invalid structure must not pass (${artifacts}/52)`);
    }
    for (const statement of typeof restore === "string" ? [restore] : restore) await connection.query(statement);
    assert.equal(await scalar(connection, probeSql), 52, `Restored structure: ${restore}`);
  };
  await drift("alter table graph_update_tasks modify name varchar(80) not null", "alter table graph_update_tasks modify name varchar(120) not null");
  await drift("alter table graph_update_tasks alter enabled set default 0", "alter table graph_update_tasks alter enabled set default 1");
  await drift("alter table graph_update_runs modify scheduled_for datetime not null", "alter table graph_update_runs modify scheduled_for datetime(3) not null");
  await drift("alter table graph_update_tasks add unexpected_column int", "alter table graph_update_tasks drop unexpected_column");
  await drift("alter table graph_update_runs modify status enum('queued','running','succeeded','failed','cancelled','paused') not null default 'queued'",
    "alter table graph_update_runs modify status enum('queued','running','succeeded','failed','cancelled') not null default 'queued'");
  for (const [table, index, original, changed] of [
    ["graph_update_tasks", "graph_update_tasks_due_idx", "(enabled,next_run_at,id)", "(enabled,id,next_run_at)"],
    ["graph_update_runs", "graph_update_runs_queue_idx", "(status,scheduled_for,lease_expires_at)", "(status,scheduled_for,lease_expires_at desc)"],
    ["graph_update_runs", "graph_update_runs_task_idx", "(task_id,id)", "(id,task_id)"]
  ]) await drift(`alter table ${table} drop index ${index}, add index ${index} ${changed}`,
    `alter table ${table} drop index ${index}, add index ${index} ${original}`);
  await drift("alter table graph_update_runs drop index graph_update_runs_slot_uidx, add index graph_update_runs_slot_uidx (task_id,scheduled_for,retry_number)",
    "alter table graph_update_runs drop index graph_update_runs_slot_uidx, add unique index graph_update_runs_slot_uidx (task_id,scheduled_for,retry_number)");
  await drift("alter table graph_update_tasks drop index graph_update_tasks_request_uidx, add unique index graph_update_tasks_request_uidx (created_by,request_key(8))",
    "alter table graph_update_tasks drop index graph_update_tasks_request_uidx, add unique index graph_update_tasks_request_uidx (created_by,request_key)");
  await drift("alter table graph_update_tasks alter index graph_update_tasks_due_idx invisible",
    "alter table graph_update_tasks alter index graph_update_tasks_due_idx visible");

  const checks = [...migrationSql.matchAll(/CONSTRAINT `(graph_update_(?:tasks|runs)_\w+_chk)` (CHECK\([^\n]+\)),?$/gm)];
  assert.equal(checks.length, 6);
  for (const match of checks) {
    const name = match[1]!;
    const table = name.startsWith("graph_update_tasks_") ? "graph_update_tasks" : "graph_update_runs";
    await drift(`alter table ${table} alter check ${name} not enforced`, `alter table ${table} alter check ${name} enforced`);
    await drift(`alter table ${table} drop check ${name}, add constraint ${name} check (1=1)`,
      `alter table ${table} drop check ${name}, add constraint ${name} ${match[2]}`);
  }
  const foreignKeys = [...migrationSql.matchAll(/ALTER TABLE `([^`]+)` ADD CONSTRAINT `([^`]+)` (FOREIGN KEY[^;]+);/g)];
  assert.equal(foreignKeys.length, 4);
  for (const [, table, name, clause] of foreignKeys) {
    await drift([`alter table ${table} drop foreign key ${name}`, `alter table ${table} add constraint ${name} ${clause!.replace("ON DELETE restrict", "ON DELETE cascade")}`],
      [`alter table ${table} drop foreign key ${name}`, `alter table ${table} add constraint ${name} ${clause}`]);
  }
  await drift(["alter table graph_update_runs drop foreign key graph_update_runs_task_id_graph_update_tasks_id_fk",
    "alter table graph_update_runs add constraint graph_update_runs_task_id_graph_update_tasks_id_fk foreign key (task_id) references graph_update_runs(id) on delete restrict on update no action"],
  ["alter table graph_update_runs drop foreign key graph_update_runs_task_id_graph_update_tasks_id_fk",
    "alter table graph_update_runs add constraint graph_update_runs_task_id_graph_update_tasks_id_fk foreign key (task_id) references graph_update_tasks(id) on delete restrict on update no action"]);
}

test("0054 空库/0053升级至当前62迁移106应用表，逐条DDL及同名结构漂移均可探测", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "0054迁移测试只能运行在隔离 MySQL 3307");
  const probeSql = await releaseProbeSql("一键部署.sh");
  assert.equal(await releaseProbeSql("verify-release.sh"), probeSql);
  const migrationSql = await readFile(migrationFile, "utf8");
  const root = await mysql.createConnection(ROOT_DATABASE);
  const databases: string[] = [];
  const connections: mysql.Connection[] = [];
  const through0053 = await migrationFolderThrough0053();
  t.after(async () => {
    for (const connection of connections) await connection.end();
    for (const databaseName of databases) await root.query(`drop database \`${databaseName}\``);
    await root.end();
    await rm(through0053, { recursive: true, force: true });
  });
  const database = async (label: string) => {
    const name = `graph_${label}_${randomUUID().replaceAll("-", "")}`;
    await root.query(`create database \`${name}\` character set utf8mb4 collate utf8mb4_unicode_ci`);
    databases.push(name);
    const connection = await mysql.createConnection({ ...ROOT_DATABASE, database: name });
    connections.push(connection);
    return connection;
  };
  const fresh = await database("fresh");
  assert.equal(await scalar(fresh, probeSql), 0);
  await migrate(drizzle(fresh), { migrationsFolder: migrationsDirectory });
  await assertCurrentShape(fresh, probeSql);
  await assertTaskAndRunConstraints(fresh);
  await migrate(drizzle(fresh), { migrationsFolder: migrationsDirectory });
  await assertCurrentShape(fresh, probeSql);
  assert.equal(await scalar(fresh, "select count(*) from graph_update_tasks"), 2);
  assert.equal(await scalar(fresh, "select count(*) from graph_update_runs"), 2);

  const upgrade = await database("upgrade");
  await upgrade.query("create view graph_update_tasks as select 1 as id");
  const malformed = await scalar(upgrade, probeSql);
  assert.ok(malformed > 0 && malformed < 52, "同名视图仍须判定为部分DDL");
  await upgrade.query("drop view graph_update_tasks");
  await migrate(drizzle(upgrade), { migrationsFolder: through0053 });
  assert.equal(await scalar(upgrade, "select count(*) from __drizzle_migrations"), 54);
  assert.equal(await scalar(upgrade, "select count(*) from information_schema.tables where table_schema=database() and table_name<>'__drizzle_migrations'"), 102);
  assert.equal(await scalar(upgrade, probeSql), 0);
  await upgrade.query("insert into users (id,name,email) values (9530,'Legacy fixture','graph-0053@example.test')");
  await upgrade.query("insert into graph_builds (version,status,node_count) values (7,'active',1)");
  await upgrade.query("insert into graph_nodes (node_type,entity_id,label,graph_version) values ('area','migration-fixture','Legacy graph',7)");
  const statements = migrationSql.split("--> statement-breakpoint").map((sql) => sql.trim()).filter(Boolean);
  for (const [index, statement] of statements.entries()) {
    await upgrade.query(statement);
    const artifacts = await scalar(upgrade, probeSql);
    assert.ok(artifacts > 0, "每一条已落地DDL都须探测到，不能误判未迁移");
    if (index < statements.length - 1) assert.ok(artifacts < 52, `DDL ${index + 1} 不应满足完整结构`);
    else assert.equal(artifacts, 52);
    assert.equal(await scalar(upgrade, "select count(*) from __drizzle_migrations"), 54, "DDL提交但迁移账本仍为0053");
  }
  await upgrade.query("drop table graph_update_runs");
  await upgrade.query("drop table graph_update_tasks");
  await migrate(drizzle(upgrade), { migrationsFolder: migrationsDirectory });
  await assertCurrentShape(upgrade, probeSql);
  assert.equal(await scalar(upgrade, "select count(*) from users where id=9530"), 1, "升级保留历史用户");
  assert.equal(await scalar(upgrade, "select count(*) from graph_builds where version=7 and status='active' and node_count=1"), 1);
  assert.equal(await scalar(upgrade, "select count(*) from graph_nodes where graph_version=7 and entity_id='migration-fixture' and label='Legacy graph'"), 1, "升级保留现有图谱版本和节点");
  await assertProbeRejectsDrift(upgrade, probeSql, migrationSql);
  await assertTaskAndRunConstraints(upgrade);
  await migrate(drizzle(upgrade), { migrationsFolder: migrationsDirectory });
  await assertCurrentShape(upgrade, probeSql);
});
