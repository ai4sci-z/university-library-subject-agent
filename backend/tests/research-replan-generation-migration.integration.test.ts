import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { databaseContents, seedHistory, sha256, rows } from "./fixtures/replan-migration.ts";
import { probeSql, deploy, release } from "./fixtures/replan-operation-release.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const migrations = resolve(import.meta.dirname, "../drizzle");
const probeName = "research_replan_generation_migration_artifact_count";
test("0059 upgrades populated 0058 unchanged and both real MySQL release probes report 49/49", {
  skip: process.env.DATABASE_URL !== TEST_DATABASE_URL
}, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  const name = `generation_migration_${randomUUID().replace(/-/g, "")}`;
  const folder = await mkdtemp(join(tmpdir(), "generation-migration-0058-"));
  let connection: mysql.Connection | null = null;
  t.after(async () => {
    await connection?.end();
    await root.query(`drop database if exists ${mysql.escapeId(name)}`);
    await root.end();
    await rm(folder, { recursive: true, force: true });
  });
  await root.query(`create database ${mysql.escapeId(name)} character set utf8mb4 collate utf8mb4_0900_ai_ci`);
  connection = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: name, timezone: "Z" });
  const sqlConnection = connection;
  await mkdir(join(folder, "meta"));
  const journal = JSON.parse(await readFile(join(migrations, "meta/_journal.json"), "utf8"));
  const prefix = { ...journal, entries: journal.entries.filter((entry: { idx: number }) => entry.idx <= 58) };
  assert.equal(prefix.entries.length, 59);
  for (const { tag } of prefix.entries) await copyFile(join(migrations, `${tag}.sql`), join(folder, `${tag}.sql`));
  await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(prefix));
  await migrate(drizzle(sqlConnection), { migrationsFolder: folder });
  await seedHistory(sqlConnection);
  const before = await databaseContents(sqlConnection, [], 105);
  const ddl = await readFile(join(migrations, "0059_research_replan_generation_jobs.sql"), "utf8");
  await t.test("0058 business rows remain byte-equivalent after current 62 migration head", async () => {
    await migrate(drizzle(sqlConnection), { migrationsFolder: migrations });
    const after = await databaseContents(sqlConnection, [], 106);
    assert.deepEqual(after.research_replan_generation_jobs, []);
    delete after.research_replan_generation_jobs;
    assert.deepEqual(after, before);
    const ledger = await rows(sqlConnection, "select hash from __drizzle_migrations order by id");
    assert.equal(ledger.length, 62); assert.equal(ledger[59]!.hash, sha256(ddl));
    const hash0058 = sha256(await readFile(join(migrations, "0058_agent_run_replan_operation.sql")));
    assert.equal(ledger[58].hash, hash0058);
  });
  const queries = [probeSql(deploy, probeName), probeSql(release, probeName)];
  for (const mode of ["STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION", "STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION,NO_BACKSLASH_ESCAPES"]) {
    await t.test(`both 49-part guards match real metadata in ${mode}`, async () => {
      await sqlConnection.query("set session sql_mode=?", [mode]);
      for (const query of queries) {
        const [result] = await sqlConnection.query<mysql.RowDataPacket[]>(query);
        assert.equal(Number(Object.values(result[0])[0]), 49);
      }
    });
  }
  await t.test("partial CHECK removal is detected by both release guards", async () => {
    await sqlConnection.query("alter table research_replan_generation_jobs drop check replan_generation_shape_chk");
    for (const query of queries) {
      const [result] = await sqlConnection.query<mysql.RowDataPacket[]>(query);
      assert.equal(Number(Object.values(result[0])[0]), 47, "Missing CHECK invalidates both exact-table-shape and enforced-CHECK probes");
    }
  });
});
