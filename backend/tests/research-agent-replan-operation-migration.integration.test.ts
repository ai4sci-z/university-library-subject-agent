import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";
import { databaseContents, insert, replan, rows, seedHistory, sha256 } from "./fixtures/replan-migration.js";
import { probeSql, guard, release, legacyRelease, releaseCountGate } from "./fixtures/replan-operation-release.js";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const rootOptions = { host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" } as const;
const migrations = resolve(import.meta.dirname, "../drizzle");
const operationColumns = ["operation", "replaces_replan_id", "replaces_constraint_hash"];
const currentReleaseColumns = ["admin_notes", "review_note", "reviewed_at"];
const checkName = "agent_run_replans_operation_chk";
const indexName = "agent_run_replans_project_run_id_hash_uidx";
const fkName = "agent_run_replans_replaces_fk";
const check = `constraint ${checkName} check (
  (operation='append' and replaces_replan_id is null and replaces_constraint_hash is null)
  or (operation='replace' and scope='plan' and target_node_key is null
    and replaces_replan_id is not null and replaces_constraint_hash is not null))`;
const foreignKey = `constraint ${fkName} foreign key (project_id,run_id,replaces_replan_id,replaces_constraint_hash)
  references agent_run_replans(project_id,run_id,id,constraint_hash) on delete restrict on update restrict`;
const unique = `unique index ${indexName} (project_id,run_id,id,constraint_hash)`;
const columnDDL = "add operation enum('append','replace') not null default 'append', add replaces_replan_id int, add replaces_constraint_hash varchar(64)";

async function legacyFolder() {
  const folder = await mkdtemp(join(tmpdir(), "replan-operation-0057-"));
  try {
    await mkdir(join(folder, "meta"));
    const journal = JSON.parse(await readFile(join(migrations, "meta/_journal.json"), "utf8"));
    journal.entries = journal.entries.filter(({ idx }: { idx: number }) => idx <= 57);
    assert.equal(journal.entries.length, 58);
    for (const { tag } of journal.entries) await copyFile(join(migrations, `${tag}.sql`), join(folder, `${tag}.sql`));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
    return folder;
  } catch (error) {
    await rm(folder, { force: true, recursive: true });
    throw error;
  }
}

async function ledger(connection: mysql.Connection, expected: number) {
  const actual = await rows(connection, "select id,hash,created_at from __drizzle_migrations order by id");
  const journal = JSON.parse(await readFile(join(migrations, "meta/_journal.json"), "utf8"));
  assert.equal(actual.length, expected);
  for (const [i, row] of actual.entries()) {
    assert.equal(row.hash, sha256(await readFile(join(migrations, `${journal.entries[i].tag}.sql`))));
    assert.equal(Number(row.created_at), journal.entries[i].when);
  }
  return actual;
}

async function count(connection: mysql.Connection, sql: string) {
  return Number(Object.values((await rows(connection, sql))[0]!)[0]);
}

// Exercise the production SQL in both metadata escaping modes, including DML-only accounts.
async function probe(connection: mysql.Connection, sql: string, expected: number) {
  const [session] = await rows(connection, "select @@session.sql_mode as mode");
  const original = String(session!.mode);
  const normal = original.split(",").filter((mode) => mode !== "NO_BACKSLASH_ESCAPES").join(",");
  try {
    for (const mode of [normal, `${normal},NO_BACKSLASH_ESCAPES`]) {
      await connection.query("set session sql_mode=?", [mode]);
      assert.equal(await count(connection, sql), expected, `probe in SQL mode ${mode}`);
    }
  } finally { await connection.query("set session sql_mode=?", [original]); }
}

function assertGuard(ledgerCount: number, artifacts: number, accepted: boolean) {
  const result = guard(ledgerCount, artifacts);
  assert.equal(result.status, accepted ? 0 : 1, result.stderr);
  assert.equal(result.stdout, accepted ? "ACCEPTED" : "ROLLBACK_BLOCKED");
}

async function legacyRelations(connection: mysql.Connection) {
  return {
    columns: await rows(connection, `select table_name,column_name,column_type,is_nullable,column_default,extra,generation_expression
      from information_schema.columns where table_schema=database() and table_name<>'research_replan_generation_jobs'
      and not (table_name='agent_run_replans' and column_name in ('operation','replaces_replan_id','replaces_constraint_hash'))
      and not (table_name='user_publications' and column_name='admin_notes')
      and not (table_name='registrations' and column_name in ('review_note','reviewed_at'))
      order by table_name,column_name`),
    indexes: await rows(connection, `select table_name,index_name,non_unique,seq_in_index,column_name,collation,sub_part,index_type,is_visible
      from information_schema.statistics where table_schema=database() and table_name<>'research_replan_generation_jobs' and index_name not in (?,?)
      order by table_name,index_name,seq_in_index`, [indexName, fkName]),
    constraints: await rows(connection, `select table_name,constraint_name,constraint_type,enforced
      from information_schema.table_constraints where table_schema=database() and table_name<>'research_replan_generation_jobs' and constraint_name not in (?,?,?)
      order by table_name,constraint_name`, [indexName, fkName, checkName]),
    foreignKeys: await rows(connection, `select k.table_name,k.constraint_name,k.column_name,k.ordinal_position,
      k.referenced_table_name,k.referenced_column_name,r.update_rule,r.delete_rule
      from information_schema.key_column_usage k join information_schema.referential_constraints r
      on r.constraint_schema=k.constraint_schema and r.table_name=k.table_name and r.constraint_name=k.constraint_name
      where k.constraint_schema=database() and k.table_name<>'research_replan_generation_jobs' and k.constraint_name<>?
      order by k.table_name,k.constraint_name,k.ordinal_position`, [fkName])
  };
}

async function assertCurrentReleaseColumns(connection: mysql.Connection) {
  const found = await rows(connection, `select table_name,column_name,column_type,is_nullable
    from information_schema.columns where table_schema=database()
      and ((table_name='user_publications' and column_name='admin_notes')
        or (table_name='registrations' and column_name in ('review_note','reviewed_at')))
    order by table_name,column_name`);
  assert.deepEqual(found, [
    { TABLE_NAME: "registrations", COLUMN_NAME: "review_note", COLUMN_TYPE: "text", IS_NULLABLE: "YES" },
    { TABLE_NAME: "registrations", COLUMN_NAME: "reviewed_at", COLUMN_TYPE: "datetime", IS_NULLABLE: "YES" },
    { TABLE_NAME: "user_publications", COLUMN_NAME: "admin_notes", COLUMN_TYPE: "text", IS_NULLABLE: "YES" }
  ]);
}

async function partialStates(connection: mysql.Connection, sql: string) {
  for (const [ddl, undo, expected] of [
    ["add operation enum('append','replace') not null default 'append'", "drop operation", 2],
    ["add operation varchar(12)", "drop operation", 1],
    ["add replaces_replan_id int", "drop replaces_replan_id", 2],
    ["add replaces_constraint_hash varchar(64)", "drop replaces_constraint_hash", 2],
    [`add ${unique}`, `drop index ${indexName}`, 2]
  ] as const) {
    await connection.query(`alter table agent_run_replans ${ddl}`);
    await probe(connection, sql, expected);
    assertGuard(58, expected, false);
    await connection.query(`alter table agent_run_replans ${undo}`);
    await probe(connection, sql, 0);
  }
  await connection.query(`alter table agent_run_replans ${columnDDL}`);
  await probe(connection, sql, 6);
  assertGuard(58, 6, false);
  await connection.query(`alter table agent_run_replan_nodes add constraint ${checkName} check (1=1)`);
  await probe(connection, sql, 7);
  assertGuard(58, 7, false);
  await connection.query(`alter table agent_run_replan_nodes drop check ${checkName}`);
  await connection.query(`alter table agent_run_replans add ${unique}, add ${check}`);
  await probe(connection, sql, 10);
  assertGuard(58, 10, false);
  await connection.query(`alter table agent_run_replans add ${foreignKey}`);
  await probe(connection, sql, 12);
  assertGuard(58, 12, false); // Both DDL phases succeeded but their journal INSERT did not.
  await connection.query(`alter table agent_run_replans drop foreign key ${fkName}, drop check ${checkName}`);
  await connection.query(`alter table agent_run_replans drop index ${fkName}, drop index ${indexName},
    drop operation, drop replaces_replan_id, drop replaces_constraint_hash`);
  await probe(connection, sql, 0);
  await ledger(connection, 58);
}

async function driftStates(connection: mysql.Connection, sql: string) {
  const results: number[] = [];
  async function alter(clauses: string) {
    for (const clause of clauses.split("; ")) await connection.query(`alter table agent_run_replans ${clause}`);
  }
  for (const [ddl, undo, expected] of [
    ["alter operation set default 'replace'", "alter operation set default 'append'", 11],
    ["modify operation enum('replace','append') not null default 'append'", "modify operation enum('append','replace') not null default 'append'", 11],
    ["modify operation enum('append','replace','other') not null default 'append'", "modify operation enum('append','replace') not null default 'append'", 11],
    ["modify operation enum('append','replace') default 'append'", "modify operation enum('append','replace') not null default 'append'", 11],
    ["alter replaces_replan_id set default 1", "alter replaces_replan_id set default null", 11],
    ["alter replaces_constraint_hash set default ''", "alter replaces_constraint_hash set default null", 11],
    [`alter check ${checkName} not enforced`, `alter check ${checkName} enforced`, 11],
    [`drop check ${checkName}`, `add ${check}`, 10],
    [`drop check ${checkName}, add constraint ${checkName} check (1=1)`, `drop check ${checkName}, add ${check}`, 11],
    [`drop check ${checkName}, add ${check.replace("scope='plan'", "scope='node'")}`, `drop check ${checkName}, add ${check}`, 11],
    [`drop check ${checkName}, add ${check.replace("'append'", "'APPEND'")}`, `drop check ${checkName}, add ${check}`, 11],
    [`drop foreign key ${fkName}`, `add ${foreignKey}`, 10],
    [`drop foreign key ${fkName}; add ${foreignKey.replaceAll("restrict", "no action")}`, `drop foreign key ${fkName}; add ${foreignKey}`, 11],
    [`drop foreign key ${fkName}; add constraint ${fkName} foreign key (project_id,run_id,replaces_replan_id)
      references agent_run_replans(project_id,run_id,id) on delete restrict on update restrict`, `drop foreign key ${fkName}; add ${foreignKey}`, 11]
  ] as const) {
    await alter(ddl);
    await probe(connection, sql, expected);
    assertGuard(59, expected, false);
    results.push(expected);
    await alter(undo);
    await probe(connection, sql, 12);
  }
  await connection.query(`alter table agent_run_replans drop foreign key ${fkName}`);
  // MySQL may bind existing incoming FKs to a newly rebuilt compatible index.
  // Remove those dependencies before replacing the referenced index in this empty fixture.
  const incoming = ["agent_run_commands", "agent_run_replan_nodes"];
  for (const table of incoming) await connection.query(`alter table ${table} drop foreign key ${table}_replan_fk`);
  for (const [ddl, undo, expected] of [
    ["modify replaces_replan_id bigint", "modify replaces_replan_id int", 9],
    ["modify replaces_constraint_hash varchar(63)", "modify replaces_constraint_hash varchar(64)", 9],
    [`drop index ${indexName}`, `add ${unique}`, 8],
    [`drop index ${indexName}; add index ${indexName} (project_id,run_id,id,constraint_hash)`, `drop index ${indexName}; add ${unique}`, 9],
    [`drop index ${indexName}; add unique index ${indexName} (project_id,run_id,constraint_hash,id)`, `drop index ${indexName}; add ${unique}`, 9],
    [`drop index ${indexName}; add unique index ${indexName} (project_id,run_id,id,constraint_hash(63))`, `drop index ${indexName}; add ${unique}`, 9]
  ] as const) {
    await alter(ddl);
    await probe(connection, sql, expected);
    assertGuard(59, expected, false);
    results.push(expected);
    await alter(undo);
    await probe(connection, sql, 10);
  }
  await connection.query(`alter table agent_run_replans add ${foreignKey}`);
  for (const table of incoming) await connection.query(`alter table ${table} add constraint ${table}_replan_fk
    foreign key (project_id,run_id,replan_id) references agent_run_replans(project_id,run_id,id) on delete restrict on update no action`);
  await probe(connection, sql, 12);
  return results;
}

async function rejected(connection: mysql.Connection, work: () => Promise<unknown>, code: string, constraint?: string) {
  const before = await rows(connection, "select * from agent_run_replans order by id");
  await assert.rejects(work(), (error: unknown) => {
    assert.equal((error as { code: string }).code, code);
    if (constraint) assert.ok((error as Error).message.includes(constraint), (error as Error).message);
    return true;
  });
  assert.deepEqual(await rows(connection, "select * from agent_run_replans order by id"), before);
}

async function writes(connection: mysql.Connection) {
  await insert(connection, "agent_run_replans", replan(5, "draft"));
  const parent = replan(4, null, "plan");
  const replace = { ...replan(6, null, "plan"), operation: "replace", replaces_replan_id: 4, replaces_constraint_hash: parent.constraint_hash };
  await insert(connection, "agent_run_replans", replace);
  assert.deepEqual(await rows(connection, "select id,operation,replaces_replan_id,replaces_constraint_hash from agent_run_replans order by id"),
    [1, 2, 3, 4, 5, 6].map((id) => ({ id, operation: id === 6 ? "replace" : "append", replaces_replan_id: id === 6 ? 4 : null,
      replaces_constraint_hash: id === 6 ? parent.constraint_hash : null })));
  const candidate = { ...replace, ...replan(7, null, "plan") };
  for (const value of [
    { ...candidate, operation: "append" },
    { ...candidate, operation: "append", replaces_replan_id: null },
    { ...candidate, operation: "append", replaces_constraint_hash: null },
    { ...candidate, replaces_replan_id: null }, { ...candidate, replaces_constraint_hash: null },
    { ...candidate, replaces_replan_id: null, replaces_constraint_hash: null },
    { ...candidate, scope: "node", target_node_key: "draft" }
  ]) await rejected(connection, () => insert(connection, "agent_run_replans", value), "ER_CHECK_CONSTRAINT_VIOLATED", checkName);
  for (const set of ["operation='append'", "replaces_replan_id=null", "replaces_constraint_hash=null", "scope='node',target_node_key='draft'"]) {
    await rejected(connection, () => connection.query(`update agent_run_replans set ${set} where id=6`), "ER_CHECK_CONSTRAINT_VIOLATED", checkName);
  }
  for (const set of ["replaces_replan_id=4", `replaces_constraint_hash='${parent.constraint_hash}'`, "operation='replace'"]) {
    await rejected(connection, () => connection.query(`update agent_run_replans set ${set} where id=5`), "ER_CHECK_CONSTRAINT_VIOLATED", checkName);
  }
  for (const [operation, code] of [[null, "ER_BAD_NULL_ERROR"], ["other", "WARN_DATA_TRUNCATED"]] as const) {
    await rejected(connection, () => insert(connection, "agent_run_replans", { ...candidate, operation }), code);
    await rejected(connection, () => connection.query("update agent_run_replans set operation=? where id=6", [operation]), code);
  }
  await insert(connection, "agent_runs", { id: 2, public_id: randomUUID(), user_id: 1, session_id: "0058-run-2", request_key: "run-2", goal: "Run isolation", state: "{}" });
  await insert(connection, "agent_run_research_bindings", { run_id: 2, project_id: 1, manuscript_id: 1, input_revision_id: 1,
    plan_id: 1, plan_version_id: 1, plan_content_hash: sha256("plan-1") });
  for (const value of [
    { ...candidate, replaces_replan_id: 999 }, { ...candidate, replaces_constraint_hash: sha256("wrong") },
    { ...candidate, run_id: 2 }
  ]) await rejected(connection, () => insert(connection, "agent_run_replans", value), "ER_NO_REFERENCED_ROW_2", fkName);
  for (const set of ["run_id=2", "replaces_replan_id=999", "replaces_constraint_hash=repeat('0',64)"]) {
    await rejected(connection, () => connection.query(`update agent_run_replans set ${set} where id=6`), "ER_NO_REFERENCED_ROW_2", fkName);
  }
  await rejected(connection, () => connection.query("delete from agent_run_replans where id=4"), "ER_ROW_IS_REFERENCED_2", fkName);
  await rejected(connection, () => connection.query("update agent_run_replans set constraint_hash=repeat('0',64) where id=4"), "ER_ROW_IS_REFERENCED_2", fkName);
  await rejected(connection, () => connection.query("update agent_run_replans set id=99 where id=4"), "ER_ROW_IS_REFERENCED_2", fkName);
  await rejected(connection, () => connection.query("update agent_run_replans set constraint_bytes=0 where id=6"), "ER_CHECK_CONSTRAINT_VIOLATED", "agent_run_replans_shape_chk");
}

async function currentContents(connection: mysql.Connection, omitColumns: string[] = []) {
  const contents = await databaseContents(connection, omitColumns, 106);
  assert.deepEqual(contents.research_replan_generation_jobs, [], "0059 adds an empty generation table without changing existing history");
  delete contents.research_replan_generation_jobs;
  return contents;
}

for (const scenario of ["fresh", "upgrade"] as const) {
  test(`0058 ${scenario}: actual MySQL migration, release probe, DML guards and retained history`, { skip: !enabled }, async (t) => {
    assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
    const sql = probeSql();
    assert.equal(probeSql(release), sql);
    const root = await mysql.createConnection(rootOptions);
    const database = `replan_operation_${scenario}_${randomUUID().replaceAll("-", "")}`;
    let connection: mysql.Connection | undefined;
    try {
      await root.query(`create database ${mysql.escapeId(database)} character set utf8mb4 collate utf8mb4_unicode_ci`);
      connection = await mysql.createConnection({ ...rootOptions, database });
      const db = drizzle(connection);
      await probe(connection, sql, 0);
      assertGuard(0, 0, true);
      if (scenario === "upgrade") {
        const folder = await legacyFolder();
        t.after(() => rm(folder, { recursive: true, force: true }));
        await migrate(db, { migrationsFolder: folder });
        const beforeLedger = await ledger(connection, 58);
        await probe(connection, sql, 0);
        assertGuard(58, 0, true);
        assert.equal(releaseCountGate(legacyRelease(), 58, beforeLedger.length).status, 0);
        await t.test("actual partial DDL including complete-but-unjournaled schema blocks restart", () => partialStates(connection!, sql));
        await seedHistory(connection);
        await connection.query("update agent_run_replans set scope='plan',target_node_key=null where id=2");
        await insert(connection, "agent_run_replans", replan(4, null, "plan"));
        const history = await databaseContents(connection);
        const relations = await legacyRelations(connection);
        await migrate(db, { migrationsFolder: migrations });
        await assertCurrentReleaseColumns(connection);
        assert.deepEqual((await ledger(connection, 62)).slice(0, 58), beforeLedger);
        assert.deepEqual(await currentContents(connection, operationColumns), history, "every original field, decision, output, JSON and timestamp survives");
        assert.deepEqual(await legacyRelations(connection), relations, "all original columns, indexes and constraints survive");
      } else {
        await migrate(db, { migrationsFolder: migrations });
        await assertCurrentReleaseColumns(connection);
        await t.test("actual drift in columns, CHECK, unique index and FK is rejected in both SQL modes", async () => {
          const counts = await driftStates(connection!, sql);
          t.diagnostic(`20 drift states: ${counts.join(",")}; restored=12/12`);
        });
        await seedHistory(connection);
        await connection.query("update agent_run_replans set scope='plan',target_node_key=null where id=2");
        await insert(connection, "agent_run_replans", replan(4, null, "plan"));
      }
      const actualLedger = await ledger(connection, 62);
      await probe(connection, sql, 12);
      await probe(connection, probeSql(release, "research_replan_scope_migration_artifact_count"), 6);
      assertGuard(actualLedger.length, 12, true);
      assert.equal(releaseCountGate(legacyRelease(), 58, actualLedger.length).status, 1, "old append-only release is rejected");
      assert.equal(releaseCountGate(release, 62, actualLedger.length).status, 0);
      assert.equal(await count(connection, "select count(*) from information_schema.tables where table_schema=database()"), 107);
      await t.test("omitted operation remains append; invalid INSERT/UPDATE and cross-run/hash self-FK writes fail atomically", () => writes(connection!));
      if (scenario === "fresh") await t.test("runtime DML-only account can run the read-only exact release probe", async () => {
        const username = `op_probe_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const password = randomUUID();
        let runtime: mysql.Connection | undefined;
        await root.query("create user ?@'%' identified by ?", [username, password]);
        try {
          await root.query(`grant select,insert,update,delete on ${mysql.escapeId(database)}.* to ?@'%'`, [username]);
          runtime = await mysql.createConnection({ ...rootOptions, database, user: username, password });
          const before = await currentContents(connection!);
          await probe(runtime, sql, 12);
          await assert.rejects(runtime.query("create table forbidden_0058 (id int)"), { code: "ER_TABLEACCESS_DENIED_ERROR" });
          assert.deepEqual(await currentContents(connection!), before);
        } finally {
          await runtime?.end();
          await root.query("drop user ?@'%'", [username]);
        }
      });
      await t.test("repeating official migrations preserves every row and all 62 ledger entries", async () => {
        const before = await currentContents(connection!);
        const beforeLedger = await ledger(connection!, 62);
        await migrate(db, { migrationsFolder: migrations });
        assert.deepEqual(await currentContents(connection!), before);
        assert.deepEqual(await ledger(connection!, 62), beforeLedger);
        await probe(connection!, sql, 12);
      });
      t.diagnostic(`${scenario}: MySQL ${String((await rows(connection, "select version() as version"))[0]!.version)}; migrations=62; application tables=106; total tables=107; 0057 probe=6/6; 0058 probe=12/12; legacy gate=blocked`);
    } finally {
      await connection?.end();
      await root.query(`drop database if exists ${mysql.escapeId(database)}`);
      await root.end();
    }
  });
}
