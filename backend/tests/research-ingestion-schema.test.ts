import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath: string) => readFileSync(path.join(backendRoot, relativePath), "utf8");
const migration = read("drizzle/0018_pretty_silver_surfer.sql");
const snapshot = JSON.parse(read("drizzle/meta/0018_snapshot.json")) as {
  prevId: string;
  tables: Record<string, {
    columns: Record<string, { type: string; notNull: boolean }>;
    indexes: Record<string, { columns: string[]; isUnique: boolean }>;
    foreignKeys: Record<string, { columnsFrom: string[]; columnsTo: string[]; tableTo: string }>;
  }>;
};
const previousSnapshot = JSON.parse(read("drizzle/meta/0017_snapshot.json")) as { id: string };

const tableNames = [
  "research_corpora",
  "research_source_objects",
  "research_corpus_sources",
  "research_ingestion_jobs",
  "research_parsed_blocks",
  "research_source_chunks",
  "research_chunk_embeddings",
  "research_parser_versions"
];

test("0018 snapshot 只在 0017 后增量建立八张摄取表", () => {
  assert.equal(snapshot.prevId, previousSnapshot.id);
  for (const tableName of tableNames) {
    assert.ok(snapshot.tables[tableName], `missing ${tableName}`);
    assert.ok(migration.includes("CREATE TABLE `" + tableName + "`"));
    assert.equal(snapshot.tables[tableName].columns.public_id.type, "varchar(36)");
    assert.equal(snapshot.tables[tableName].columns.public_id.notNull, true);
  }
  assert.match(migration, /ALTER TABLE `source_snapshots` ADD `object_id` int/);
  assert.equal(snapshot.tables.source_snapshots.columns.object_id.notNull, false);
});

test("对象内容寻址、正文 MEDIUMTEXT 与复合项目血缘由数据库约束", () => {
  assert.deepEqual(
    snapshot.tables.research_source_objects.indexes.research_source_objects_project_sha_uidx,
    { name: "research_source_objects_project_sha_uidx", columns: ["project_id", "sha256"], isUnique: true }
  );
  assert.equal(snapshot.tables.research_parsed_blocks.columns.content.type, "mediumtext");
  assert.equal(snapshot.tables.research_source_chunks.columns.content.type, "mediumtext");
  assert.deepEqual(
    snapshot.tables.source_snapshots.foreignKeys.source_snapshots_project_object_fk.columnsFrom,
    ["project_id", "object_id"]
  );
  assert.deepEqual(
    snapshot.tables.research_parsed_blocks.foreignKeys.research_parsed_blocks_job_fk.columnsFrom,
    ["project_id", "corpus_source_id", "snapshot_id", "ingestion_job_id"]
  );
  assert.deepEqual(
    snapshot.tables.research_source_chunks.foreignKeys.research_source_chunks_job_fk.columnsFrom,
    ["project_id", "corpus_source_id", "snapshot_id", "ingestion_job_id"]
  );
  assert.deepEqual(
    snapshot.tables.research_chunk_embeddings.foreignKeys.research_chunk_embeddings_chunk_fk.columnsFrom,
    ["project_id", "corpus_source_id", "snapshot_id", "ingestion_job_id", "chunk_id"]
  );
});

test("摄取作业契约覆盖状态机、CAS、租约、检查点和人工控制", () => {
  const job = snapshot.tables.research_ingestion_jobs;
  assert.equal(job.columns.status.type, "enum('queued','running','paused','completed','failed','cancelled')");
  assert.equal(job.columns.phase.type, "enum('verify','parse','chunk','embed','index','finalize')");
  for (const column of [
    "version",
    "request_key",
    "input_hash",
    "checkpoint_version",
    "checkpoint",
    "lease_owner",
    "lease_expires_at",
    "heartbeat_at",
    "pause_requested_at",
    "cancel_requested_at",
    "next_attempt_at",
    "dead_lettered_at"
  ]) assert.ok(job.columns[column], `missing research_ingestion_jobs.${column}`);
});
