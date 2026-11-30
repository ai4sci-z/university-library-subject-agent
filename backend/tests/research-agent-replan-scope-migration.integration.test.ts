import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";
import { databaseContents, insert, replan, rows, seedHistory, sha256 } from "./fixtures/replan-migration.js";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const TEST_MIGRATION_DATABASE_URL = "mysql://root:test_root_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const migrationsDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle");
const migrationName = "0057_agent_run_replan_scope";
const scopeCheck = "agent_run_replans_scope_target_chk";

async function releaseProbeSql(scriptName: string) {
  const script = await readFile(resolve(migrationsDirectory, "../../deploy", scriptName), "utf8");
  const probe = script.match(/^research_replan_scope_migration_artifact_count\(\) \{\n[\s\S]*?^\}/m)?.[0];
  assert.ok(probe, `${scriptName} must contain the 0057 probe`);
  // Only the extracted function runs, with Compose replaced by a SQL-argument capture.
  const result = spawnSync("bash", ["-c", `set -euo pipefail
exec 3>&1
docker() { exit 99; }
compose() { printf '%s' "\${@: -1}" >&3; printf '0'; }
${probe}
research_replan_scope_migration_artifact_count >/dev/null
`], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^select\s/);
  return result.stdout;
}

async function probeCount(connection: mysql.Connection, probeSql: string) {
  const [session] = await rows(connection, "select @@session.sql_mode as mode");
  const originalMode = String(session!.mode);
  const defaultMode = originalMode.split(",").filter((mode) => mode !== "NO_BACKSLASH_ESCAPES").join(",");
  let count: number | undefined;
  try {
    for (const mode of [defaultMode, [defaultMode, "NO_BACKSLASH_ESCAPES"].filter(Boolean).join(",")]) {
      await connection.query("set session sql_mode=?", [mode]);
      const actual = Number(Object.values((await rows(connection, probeSql))[0]!)[0]);
      if (count === undefined) count = actual;
      else assert.equal(actual, count, "release probe must not depend on backslash SQL mode");
    }
    return count!;
  } finally {
    await connection.query("set session sql_mode=?", [originalMode]);
  }
}

async function assertProbeDrift(connection: mysql.Connection, probeSql: string) {
  const checkClause = "check ((scope='node' and target_node_key is not null) or (scope='plan' and target_node_key is null))";
  const counts: number[] = [];
  for (const [change, restore] of [
    ["alter table agent_run_replans alter scope set default 'plan'", "alter table agent_run_replans alter scope set default 'node'"],
    [`alter table agent_run_replans alter check ${scopeCheck} not enforced`, `alter table agent_run_replans alter check ${scopeCheck} enforced`],
    [`alter table agent_run_replans drop check ${scopeCheck}`, `alter table agent_run_replans add constraint ${scopeCheck} ${checkClause}`],
    [`alter table agent_run_replans drop check ${scopeCheck}, add constraint ${scopeCheck} check (1=1)`,
      `alter table agent_run_replans drop check ${scopeCheck}, add constraint ${scopeCheck} ${checkClause}`],
    ["alter table agent_run_replans modify target_node_key varchar(63)", "alter table agent_run_replans modify target_node_key varchar(64)"],
    ["alter table agent_run_replans alter target_node_key set default ''", "alter table agent_run_replans alter target_node_key drop default"],
    ["alter table agent_run_replans modify scope enum('node','plan','global') not null default 'node'",
      "alter table agent_run_replans modify scope enum('node','plan') not null default 'node'"],
    ["alter table agent_run_replans modify scope enum('plan','node') not null default 'node'",
      "alter table agent_run_replans modify scope enum('node','plan') not null default 'node'"]
  ]) {
    await connection.query(change!);
    const count = await probeCount(connection, probeSql);
    counts.push(count);
    assert.equal(count, change === `alter table agent_run_replans drop check ${scopeCheck}` ? 4 : 5,
      `Drift must be detected: ${change} (${count}/6)`);
    await connection.query(restore!);
    assert.equal(await probeCount(connection, probeSql), 6, `Restored structure: ${restore}`);
  }
  return counts;
}

async function assertPartialProbe(connection: mysql.Connection, probeSql: string) {
  for (const [change, restore, expected] of [
    ["alter table agent_run_replans add scope enum('node','plan') not null default 'node'", "alter table agent_run_replans drop scope", 2],
    ["alter table agent_run_replans modify target_node_key varchar(64)", "alter table agent_run_replans modify target_node_key varchar(64) not null", 2],
    ["alter table agent_run_replans modify target_node_key varchar(63) not null", "alter table agent_run_replans modify target_node_key varchar(64) not null", 1]
  ] as const) {
    await connection.query(change);
    assert.equal(await probeCount(connection, probeSql), expected, change);
    await connection.query(restore);
    assert.equal(await probeCount(connection, probeSql), 0);
  }
  await connection.query("alter table agent_run_replans add scope enum('node','plan') not null default 'node', modify target_node_key varchar(64)");
  assert.equal(await probeCount(connection, probeSql), 4, "columns without CHECK");
  for (const [table, clause] of [
    ["agent_run_replans", "check (1=1)"],
    ["agent_run_replans", "check ((scope='node' and target_node_key is null) or (scope='plan' and target_node_key is not null))"],
    ["agent_run_replan_nodes", "check (1=1)"]
  ]) {
    await connection.query(`alter table ${table} add constraint ${scopeCheck} ${clause}`);
    assert.equal(await probeCount(connection, probeSql), 5, `Wrong CHECK on ${table}: ${clause}`);
    await connection.query(`alter table ${table} drop check ${scopeCheck}`);
  }
  await connection.query("alter table agent_run_replans drop scope, modify target_node_key varchar(64) not null");
  assert.equal(await probeCount(connection, probeSql), 0);
  await assertHead(connection, 56);
}

async function migrationFolderThrough(head: 56 | 57) {
  const destination = await mkdtemp(join(tmpdir(), `subject-agent-replan-${head}-`));
  try {
    await mkdir(join(destination, "meta"));
    const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string; when: number }>;
    };
    journal.entries = journal.entries.filter((entry) => entry.idx <= head);
    assert.equal(journal.entries.length, head + 1);
    assert.equal(journal.entries.at(-1)?.tag, head === 56 ? "0056_research_embedding_space" : migrationName);
    for (const entry of journal.entries) {
      await copyFile(join(migrationsDirectory, `${entry.tag}.sql`), join(destination, `${entry.tag}.sql`));
    }
    await writeFile(join(destination, "meta/_journal.json"), JSON.stringify(journal));
    return destination;
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function relationalShape(connection: mysql.Connection) {
  return {
    foreignKeys: await rows(connection, `select k.table_name,k.constraint_name,k.column_name,k.ordinal_position,
      k.referenced_table_name,k.referenced_column_name,r.update_rule,r.delete_rule
      from information_schema.key_column_usage k join information_schema.referential_constraints r
      on r.constraint_schema=k.constraint_schema and r.constraint_name=k.constraint_name and r.table_name=k.table_name
      where k.constraint_schema=database() order by k.table_name,k.constraint_name,k.ordinal_position`),
    indexes: await rows(connection, `select table_name,index_name,non_unique,seq_in_index,column_name,
      collation,sub_part,index_type,is_visible from information_schema.statistics
      where table_schema=database() order by table_name,index_name,seq_in_index`),
    checks: await rows(connection, `select c.table_name,c.constraint_name,c.enforced,cc.check_clause
      from information_schema.table_constraints c join information_schema.check_constraints cc
      on cc.constraint_schema=c.constraint_schema and cc.constraint_name=c.constraint_name
      where c.constraint_schema=database() and c.constraint_type='CHECK' and c.constraint_name<>?
      order by c.table_name,c.constraint_name`, [scopeCheck])
  };
}

async function assertHead(connection: mysql.Connection, head: 56 | 57) {
  const ledger = await rows(connection, "select id,hash,created_at from __drizzle_migrations order by id");
  assert.equal(ledger.length, head + 1);
  const filename = head === 56 ? "0056_research_embedding_space.sql" : `${migrationName}.sql`;
  assert.equal(ledger.at(-1)?.hash, sha256(await readFile(join(migrationsDirectory, filename))));
  return ledger;
}

async function assertScopeShape(connection: mysql.Connection) {
  assert.deepEqual(await rows(connection, `select column_name,column_type,is_nullable,column_default
    from information_schema.columns where table_schema=database() and table_name='agent_run_replans'
    and column_name in ('scope','target_node_key') order by column_name`), [
    { COLUMN_NAME: "scope", COLUMN_TYPE: "enum('node','plan')", IS_NULLABLE: "NO", COLUMN_DEFAULT: "node" },
    { COLUMN_NAME: "target_node_key", COLUMN_TYPE: "varchar(64)", IS_NULLABLE: "YES", COLUMN_DEFAULT: null }
  ]);
  const checks = await rows(connection, `select constraint_name,enforced from information_schema.table_constraints
    where constraint_schema=database() and table_name='agent_run_replans' and constraint_type='CHECK'
    order by constraint_name`);
  assert.deepEqual(checks, [
    { CONSTRAINT_NAME: "agent_run_replans_scope_target_chk", ENFORCED: "YES" },
    { CONSTRAINT_NAME: "agent_run_replans_shape_chk", ENFORCED: "YES" }
  ]);
}

async function assertRejected(connection: mysql.Connection, operation: () => Promise<unknown>, code: string, constraint?: string) {
  const before = await rows(connection, "select * from agent_run_replans order by id");
  await assert.rejects(operation(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    if (constraint) assert.ok((error as Error).message.includes(constraint), `Expected rejection by ${constraint}`);
    return true;
  });
  assert.deepEqual(await rows(connection, "select * from agent_run_replans order by id"), before, "rejected writes must have no side effects");
}

async function assertScopeWrites(connection: mysql.Connection) {
  await insert(connection, "agent_run_replans", replan(4, "draft"));
  await insert(connection, "agent_run_replans", replan(5, "retrieve", "node"));
  await insert(connection, "agent_run_replans", replan(6, null, "plan"));
  assert.deepEqual(await rows(connection, "select id,scope,target_node_key from agent_run_replans where id>=4 order by id"), [
    { id: 4, scope: "node", target_node_key: "draft" },
    { id: 5, scope: "node", target_node_key: "retrieve" },
    { id: 6, scope: "plan", target_node_key: null }
  ]);
  for (const value of [replan(7, null), replan(7, null, "node"), replan(7, "draft", "plan")]) {
    await assertRejected(connection, () => insert(connection, "agent_run_replans", value), "ER_CHECK_CONSTRAINT_VIOLATED", scopeCheck);
  }
  for (const statement of [
    "update agent_run_replans set target_node_key=null where id=4",
    "update agent_run_replans set scope='plan' where id=5",
    "update agent_run_replans set target_node_key='draft' where id=6",
    "update agent_run_replans set scope='node' where id=6"
  ]) await assertRejected(connection, () => connection.query(statement), "ER_CHECK_CONSTRAINT_VIOLATED", scopeCheck);
  for (const [scope, code] of [[null, "ER_BAD_NULL_ERROR"], ["global", "WARN_DATA_TRUNCATED"]] as const) {
    await assertRejected(connection, () => insert(connection, "agent_run_replans", replan(7, "draft", scope)), code);
    await assertRejected(connection, () => connection.query("update agent_run_replans set scope=? where id=4", [scope]), code);
  }
  await connection.query("update agent_run_replans set scope='plan',target_node_key=null where id=5");
  await connection.query("update agent_run_replans set scope='node',target_node_key='retrieve' where id=5");
  assert.deepEqual(await rows(connection, "select scope,target_node_key from agent_run_replans where id=5"), [
    { scope: "node", target_node_key: "retrieve" }
  ]);
}

async function assertHistoryGuards(connection: mysql.Connection) {
  for (const id of [4, 6]) {
    for (const assignment of ["run_id=999", "project_id=999", "plan_id=999", "base_plan_version_id=999",
      "candidate_plan_version_id=999", "base_plan_content_hash=repeat('0',64)", "candidate_plan_content_hash=repeat('0',64)"]) {
      await assertRejected(connection, () => connection.query(`update agent_run_replans set ${assignment} where id=?`, [id]), "ER_NO_REFERENCED_ROW_2");
    }
    await assertRejected(connection, () => connection.query("update agent_run_replans set constraint_bytes=0 where id=?", [id]),
      "ER_CHECK_CONSTRAINT_VIOLATED", "agent_run_replans_shape_chk");
    await assertRejected(connection, () => connection.query("update agent_run_replans set status='approved' where id=?", [id]),
      "ER_CHECK_CONSTRAINT_VIOLATED", "agent_run_replans_shape_chk");
  }
  await assertRejected(connection, () => insert(connection, "agent_run_replans", { ...replan(7, null, "plan"), request_key: "replan-1" }), "ER_DUP_ENTRY");
  await assertRejected(connection, () => insert(connection, "agent_run_replans", {
    ...replan(7, null, "plan"), candidate_plan_version_id: 2, candidate_plan_content_hash: sha256("plan-2")
  }), "ER_DUP_ENTRY");
  for (const table of ["agent_run_replans", "research_plan_versions", "research_plan_node_runs"]) {
    await assertRejected(connection, () => connection.query(`delete from ${mysql.escapeId(table)} where id=1`), "ER_ROW_IS_REFERENCED_2");
  }
  await assertRejected(connection, () => connection.query("delete from agent_run_research_bindings where run_id=1"), "ER_ROW_IS_REFERENCED_2");
  for (const table of ["agent_run_commands", "agent_run_replan_nodes"]) {
    await assert.rejects(connection.query(`update ${mysql.escapeId(table)} set replan_id=999 where replan_id=1`), { code: "ER_NO_REFERENCED_ROW_2" });
  }
}

for (const scenario of ["fresh", "upgrade"] as const) {
  test(`0057 replan scope ${scenario}: real MySQL defaults, checks, history and foreign keys`, { skip: !enabled }, async (t) => {
    assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
    const probeSql = await releaseProbeSql("一键部署.sh");
    assert.equal(await releaseProbeSql("verify-release.sh"), probeSql);
    const migrationUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? TEST_MIGRATION_DATABASE_URL);
    assert.ok(migrationUrl.protocol === "mysql:" && migrationUrl.hostname === "127.0.0.1"
      && migrationUrl.port === "3307" && migrationUrl.username === "root" && migrationUrl.pathname === "/subject_agent_test",
    "Use only the isolated runner's migration account on 3307");
    const folder = await migrationFolderThrough(57);
    t.after(() => rm(folder, { recursive: true, force: true }));
    const root = await mysql.createConnection(migrationUrl.toString());
    t.after(() => root.end());
    const databaseName = `replan_scope_${scenario}_${randomUUID().replaceAll("-", "")}`;
    await root.query(`create database ${mysql.escapeId(databaseName)} character set utf8mb4 collate utf8mb4_unicode_ci`);
    let connection: mysql.Connection | undefined;
    try {
      migrationUrl.pathname = `/${databaseName}`;
      connection = await mysql.createConnection(migrationUrl.toString());
      const db = drizzle(connection);
      assert.equal(await probeCount(connection, probeSql), 0, "fresh database has no 0057 artifacts");
      if (scenario === "upgrade") {
        const previousFolder = await migrationFolderThrough(56);
        t.after(() => rm(previousFolder, { recursive: true, force: true }));
        await migrate(db, { migrationsFolder: previousFolder });
        const oldLedger = await assertHead(connection, 56);
        assert.equal(await probeCount(connection, probeSql), 0, "0056 must not be mistaken for a partial 0057");
        await t.test("0056 partial column changes and wrong-table/inverted CHECK are distinguishable", async () => {
          await assertPartialProbe(connection!, probeSql);
          t.diagnostic("Both SQL modes: partial scope-only=2, nullable-only=2, old-varchar63=1, columns-only=4, tautology/inverted/wrong-table=5; restored=0");
        });
        assert.deepEqual(await rows(connection, `select column_name from information_schema.columns
          where table_schema=database() and table_name='agent_run_replans' and column_name='scope'`), []);
        await seedHistory(connection);
        const history = await databaseContents(connection);
        const relations = await relationalShape(connection);
        await migrate(db, { migrationsFolder: folder });
        assert.deepEqual((await assertHead(connection, 57)).slice(0, 57), oldLedger, "old migration hashes must be preserved");
        assert.deepEqual(await databaseContents(connection, ["scope"]), history, "all 0056 rows must survive byte-for-byte");
        assert.deepEqual(await relationalShape(connection), relations, "all old indexes, checks and incoming/outgoing FKs must survive");
      } else {
        await migrate(db, { migrationsFolder: folder });
        await seedHistory(connection);
      }
      await assertHead(connection, 57);
      await assertScopeShape(connection);
      assert.equal(await probeCount(connection, probeSql), 6, "actual deployment and release SQL must recognize 0057");
      if (scenario === "fresh") await t.test("DML-only account sees the exact CHECK and full probe while DDL is denied", async () => {
        const username = `replan_probe_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const password = randomUUID();
        await root.query("create user ?@'%' identified by ?", [username, password]);
        let runtime: mysql.Connection | undefined;
        try {
          await root.query(`grant select,insert,update,delete on ${mysql.escapeId(databaseName)}.* to ?@'%'`, [username]);
          const url = new URL(migrationUrl);
          url.username = username; url.password = password;
          runtime = await mysql.createConnection(url.toString());
          const grants = await rows(runtime, "show grants");
          assert.ok(grants.some((row) => Object.values(row).some((value) => String(value).includes("GRANT SELECT, INSERT, UPDATE, DELETE ON"))));
          await assert.rejects(runtime.query("create table forbidden_probe_ddl (id int)"), { code: "ER_TABLEACCESS_DENIED_ERROR" });
          const before = await databaseContents(connection!);
          assert.equal(await probeCount(runtime, probeSql), 6);
          const check = await rows(runtime, `select check_clause from information_schema.check_constraints
            where constraint_schema=database() and constraint_name=?`, [scopeCheck]);
          assert.equal(check.length, 1);
          t.diagnostic(`Both SQL modes: DML-only probe=6; exact comparison passed; CHECK_CLAUSE=${String(check[0]!.CHECK_CLAUSE)}`);
          assert.deepEqual(await databaseContents(connection!), before, "the release probe is read-only");
        } finally {
          await runtime?.end();
          await root.query("drop user ?@'%'", [username]);
        }
      });
      assert.deepEqual(await rows(connection, "select id,scope,status,target_node_key from agent_run_replans order by id"), [
        { id: 1, scope: "node", status: "proposed", target_node_key: "draft" },
        { id: 2, scope: "node", status: "approved", target_node_key: "draft" },
        { id: 3, scope: "node", status: "rejected", target_node_key: "draft" }
      ]);
      await t.test("node default and plan/null succeed; invalid INSERT and UPDATE are rejected atomically", () => assertScopeWrites(connection!));
      await t.test("legacy and global replans retain exact-hash FKs, uniqueness and decision guards", () => assertHistoryGuards(connection!));
      await t.test("actual release SQL rejects missing/disabled/forged CHECK and column drift", async () => {
        const counts = await assertProbeDrift(connection!, probeSql);
        t.diagnostic(`Both SQL modes: complete drift probe counts=${counts.join(",")}; restored=6`);
      });
      await t.test("repeating the official migrator is a no-op for every row and migration hash", async () => {
        const before = await databaseContents(connection!);
        const ledger = await assertHead(connection!, 57);
        await migrate(db, { migrationsFolder: folder });
        assert.deepEqual(await databaseContents(connection!), before);
        assert.deepEqual(await assertHead(connection!, 57), ledger);
        await assertScopeShape(connection!);
      });
    } finally {
      await connection?.end();
      await root.query(`drop database ${mysql.escapeId(databaseName)}`);
    }
  });
}
