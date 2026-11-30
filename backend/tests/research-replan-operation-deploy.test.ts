import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { sha256 } from "./fixtures/replan-migration.js";
import { deploy, release, root, shell, shellFunction, probeName, guardName, probeSql, guard,
  legacyRelease, releaseCountGate } from "./fixtures/replan-operation-release.js";

const read = (file: string) => readFileSync(resolve(root, file), "utf8");

test("legacy count gate runs from an exported source tree without Git history", async (t) => {
  const exported = await mkdtemp(resolve(tmpdir(), "replan-release-export-"));
  t.after(() => rm(exported, { recursive: true, force: true }));
  await mkdir(resolve(exported, "backend/tests/fixtures"), { recursive: true });
  await mkdir(resolve(exported, "deploy"));
  await writeFile(resolve(exported, "package.json"), '{"type":"module"}\n');
  for (const file of ["deploy/verify-release.sh", "deploy/一键部署.sh",
    "backend/tests/fixtures/replan-operation-release.ts",
    "backend/tests/fixtures/replan-release-count-gate.e8d0082.json"]) {
    await copyFile(resolve(root, file), resolve(exported, file));
  }
  const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { legacyRelease, releaseCountGate } from './backend/tests/fixtures/replan-operation-release.ts';
    assert.equal(existsSync('.git'), false);
    const legacy = legacyRelease();
    assert.equal(releaseCountGate(legacy, 58, 58).status, 0);
    assert.equal(releaseCountGate(legacy, 58, 59).status, 1);
    assert.equal(releaseCountGate(legacy, 59, 59).status, 1);
    console.log('ARCHIVE_GATE_OK');
  `], { cwd: exported, encoding: "utf8", timeout: 5000,
    env: { ...process.env, GIT_DIR: resolve(exported, ".git") } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "ARCHIVE_GATE_OK");
});

test("0058 uses additive DDL in FK dependency order and preserves the immutable 0057 hash and snapshot", () => {
  assert.equal(sha256(read("backend/drizzle/0057_agent_run_replan_scope.sql")), "19a0a898b8e48e2a50b394259a647afda769028944224df0a041e404a312bb47");
  assert.equal(sha256(read("backend/drizzle/meta/0057_snapshot.json")), "63af47ce3af030dcc58dbcdba667d7dc7e197d18f1d5e40533fbbf2539521841");
  const sql = read("backend/drizzle/0058_agent_run_replan_operation.sql").replace(/^--.*$/gm, "");
  assert.equal((sql.match(/ALTER TABLE/g) ?? []).length, 2);
  assert.equal((sql.match(/;/g) ?? []).length, 2);
  assert.doesNotMatch(sql, /\b(MODIFY|DROP|INSERT|DELETE|UPDATE|CREATE)\b(?! restrict)/i);
  const previous = JSON.parse(read("backend/drizzle/meta/0057_snapshot.json"));
  const current = JSON.parse(read("backend/drizzle/meta/0058_snapshot.json"));
  assert.equal(current.prevId, previous.id);
  assert.equal(Object.keys(current.tables).length, 105);
  const oldTable = previous.tables.agent_run_replans;
  const newTable = current.tables.agent_run_replans;
  for (const kind of ["columns", "indexes", "foreignKeys", "checkConstraint", "uniqueConstraints", "compositePrimaryKeys"]) {
    for (const [name, value] of Object.entries(oldTable[kind])) assert.deepEqual(newTable[kind][name], value, name);
  }
  delete current.tables.agent_run_replans;
  delete previous.tables.agent_run_replans;
  assert.deepEqual(current.tables, previous.tables);
});

test("0058 deployment and release share the same literal read-only SQL at all four 0057 checkpoints", () => {
  assert.equal(probeSql(), probeSql(release));
  assert.doesNotMatch(probeSql(), /\b(update|insert|delete|alter|drop|create)\b/i);
  const calls = [...deploy.matchAll(new RegExp(`^ {0,2}${guardName}$`, "gm"))].map((match) => match.index!);
  assert.equal(calls.length, 4);
  const backup = deploy.indexOf("if MIGRATION_BACKUP_OUTPUT=");
  const build = deploy.indexOf("compose --profile tools build migrate ops");
  const ddl = deploy.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
  const failed = deploy.indexOf('die "数据库迁移命令失败。');
  assert.ok(calls[0]! < backup && calls[1]! > build && calls[1]! < ddl);
  assert.ok(calls[2]! > ddl && calls[2]! < failed && calls[3]! > failed && calls[3]! < deploy.indexOf("\nTABLE_COUNT="));
  assert.equal((deploy.match(/abort_partial_research_replan_scope_migration\n\s*abort_partial_research_replan_operation_migration/g) ?? []).length, 4);
});

test("0058 guard exhaustively rejects partial, uncommitted and unknown state and blocks rollback", () => {
  for (const ledger of [0, 57, 58, 59, 60]) {
    for (let artifacts = 0; artifacts <= 12; artifacts++) {
      const accepted = ledger < 59 ? artifacts === 0 : artifacts === 12;
      const result = guard(ledger, artifacts);
      assert.equal(result.status, accepted ? 0 : 1, `${ledger}/${artifacts}: ${result.stderr}`);
      assert.equal(result.stdout, accepted ? "ACCEPTED" : "ROLLBACK_BLOCKED");
    }
  }
  for (const ledger of [58, 59]) {
    for (const artifact of ["", " ", "00", "012", "13", "-1", "1.5", "0\n0", "12\n12", "unknown"]) {
      assert.equal(guard(ledger, artifact).stdout, "ROLLBACK_BLOCKED");
    }
    for (const [probeStatus, ledgerStatus] of [[1, 0], [0, 1]]) {
      for (const count of [0, 12]) assert.equal(guard(ledger, count, probeStatus, ledgerStatus).stdout, "ROLLBACK_BLOCKED");
    }
  }
});

test("current release requires 62 hashes; actual legacy 0057 gate refuses the replace-capable DB", () => {
  const legacy = legacyRelease();
  for (const source of [58, 59, 60, 61, 62]) for (const applied of [58, 59, 60, 61, 62]) {
    assert.equal(releaseCountGate(release, source, applied).status, source === 62 && applied === 62 ? 0 : 1);
  }
  assert.equal(releaseCountGate(legacy, 58, 58).status, 0);
  assert.equal(releaseCountGate(legacy, 58, 59).status, 1);
  const journal = JSON.parse(read("backend/drizzle/meta/_journal.json"));
  assert.equal(journal.entries.length, 62);
  assert.equal(journal.entries[59].tag, "0059_research_replan_generation_jobs");
  assert.equal(journal.entries[60].tag, "0060_curvy_roland_deschain");
  assert.equal(journal.entries[61].tag, "0061_petite_gertrude_yorkes");
  const hashes = journal.entries.map(({ tag }: { tag: string }) => sha256(read(`backend/drizzle/${tag}.sql`)));
  for (const [source, applied, expected] of [
    [hashes, hashes.slice(0, 58), "PENDING"], [hashes, hashes, "NOOP"],
    [hashes.slice(0, 58), hashes, ""], [hashes, [...hashes.slice(0, 57), "0".repeat(64)], ""]
  ] as const) {
    const result = shell('source deploy/lib/release-safety.sh; classify_migration_plan "$1" "$2" "$3" "$4"',
      String(source.length), String(applied.length), source.join("\n"), applied.join("\n"));
    assert.equal(result.status, expected ? 0 : 1, result.stderr);
    assert.equal(result.stdout, expected);
  }
});

test("0058 release probe fails closed on every incomplete count, malformed output and SQL failure", () => {
  const gate = release.match(/^research_replan_operation_shape=[\s\S]*?^pass [^\n]*/m)?.[0];
  assert.ok(gate);
  for (const count of [...Array.from({ length: 14 }, (_, i) => String(i)), "", "012", "12\n12"]) {
    for (const status of [0, 1]) {
      const result = shell(`test_count="$1"; test_status="$2"
compose() { printf '%s' "$test_count"; return "$test_status"; }
fail() { exit 1; }
pass() { printf 'ACCEPTED'; }
${shellFunction(probeName, release)}
${gate}`, count, String(status));
      assert.equal(result.status, count === "12" && status === 0 ? 0 : 1);
    }
  }
});

test("58-to-59 migration failure and drift leave all writers stopped without retagging old images", () => {
  for (const [current, entered, partial] of [["58", "1", "0"], ["59", "1", "0"], ["", "1", "0"], ["58", "0", "1"]]) {
    const result = shell(`source deploy/lib/release-safety.sh
exec 3>&1
test_current="$1"
ROLLBACK_MIGRATION_WINDOW_ENTERED="$2"
ROLLBACK_PREEXISTING_PARTIAL="$3"
ROLLBACK_MIGRATION_LEDGER_COUNT=58
ROLLBACK_PENDING_MIGRATIONS=1
ROLLBACK_DONE=0
ROLLBACK_BACKEND=old-backend
ROLLBACK_PRODUCT_BATCH_RUN_COUNT=0
ROLLBACK_NEW_APPLICATION_STARTED=0
warn() { :; }
compose() { printf '%s\n' "$*" >&3; [ "$1" = stop ]; }
docker() { [ "$1 $2" = 'image inspect' ] || { printf 'UNSAFE' >&3; return 99; }; printf 'old-image'; }
migration_ledger_count_strict() { printf '%s' "$test_current"; }
publication_database_state_strict() { printf 'compatible'; }
publication_protocol_for_image() { printf 'V1'; }
publication_rollback_is_compatible() { return 0; }
publication_service_is_stopped() { return 0; }
persist_forward_fix_evidence() { printf 'FORWARD_FIX\n' >&3; }
rollback_startup_failed() { printf 'STOP_FAILED' >&3; }
${shellFunction("stop_application_services_fail_closed")}
${shellFunction("restore_rollback_images")}
restore_rollback_images
printf 'SCOPE:%s' "$ROLLBACK_APPLICATION_SCOPE"`, current!, entered!, partial!);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SCOPE:FAIL_CLOSED$/);
    assert.match(result.stdout, /FORWARD_FIX/);
    assert.doesNotMatch(result.stdout, /UNSAFE|STOP_FAILED|\b(start|up|tag)\b/);
    for (const service of ["frontend", "backend", "ingestion-worker", "index-worker", "summary-worker", "revision-worker",
      "eval-worker", "graph-update-worker", "word-worker", "image-worker", "image-sanitizer"]) assert.ok(result.stdout.includes(`stop ${service}\n`));
  }
});
