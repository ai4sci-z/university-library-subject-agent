import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { sha256 } from "./fixtures/replan-migration.js";
import { deploy, release, root, shell, shellFunction, probeSql, releaseCountGate,
  legacyRelease } from "./fixtures/replan-operation-release.js";

const probeName = "research_replan_generation_migration_artifact_count";
const guardName = "abort_partial_research_replan_generation_migration";
const read = (file: string) => readFileSync(resolve(root, file), "utf8");

function generationGuard(ledger: string | number, artifacts: string | number, probeStatus = 0, ledgerStatus = 0) {
  return shell(`source deploy/lib/release-safety.sh
ROLLBACK_PREEXISTING_PARTIAL=0
MIGRATION_BACKUP_REF=fixture-backup
test_artifacts="$2"; test_probe_status="$3"
compose() { printf '%s' "$test_artifacts"; return "$test_probe_status"; }
test_ledger="$1"; test_ledger_status="$4"
migration_ledger_count_strict() { printf '%s' "$test_ledger"; return "$test_ledger_status"; }
die() {
  if rollback_database_is_unchanged "$test_ledger" "$test_ledger" 0 1 "$ROLLBACK_PREEXISTING_PARTIAL"; then
    printf 'UNSAFE_ROLLBACK'
  else
    printf 'ROLLBACK_BLOCKED'
  fi
  exit 1
}
${["partial_migration_die", "assert_migration_artifact_state", probeName, guardName].map((name) => shellFunction(name)).join("\n")}
${guardName}
printf 'ACCEPTED'`, String(ledger), String(artifacts), String(probeStatus), String(ledgerStatus));
}

test("0059 adds one generation table after immutable 0058; current release uses 62/106/107", () => {
  assert.equal(sha256(read("backend/drizzle/0058_agent_run_replan_operation.sql")), "fe1c0d90f3a1104dd0a68fae1dd54e2847e770ffc7d5b0c1fa052e6bd017f075");
  assert.equal(sha256(read("backend/drizzle/meta/0058_snapshot.json")), "c0e9369eb371beee0f46f0b13a956d6e8fccc7bf91e88ac2b36ad6bebaaa3b33");
  const previous = JSON.parse(read("backend/drizzle/meta/0058_snapshot.json"));
  const current = JSON.parse(read("backend/drizzle/meta/0059_snapshot.json"));
  assert.equal(current.prevId, previous.id);
  assert.equal(Object.keys(previous.tables).length, 105);
  assert.equal(Object.keys(current.tables).length, 106);
  const table = current.tables.research_replan_generation_jobs;
  assert.equal(Object.keys(table.columns).length, 35);
  assert.equal(Object.keys(table.foreignKeys).length, 5);
  assert.equal(Object.keys(table.checkConstraint).length, 1);
  delete current.tables.research_replan_generation_jobs;
  assert.deepEqual(current.tables, previous.tables, "Existing tables and historical replan contracts stay unchanged");
  const ddl = read("backend/drizzle/0059_research_replan_generation_jobs.sql");
  const statements = ddl.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 7);
  assert.match(statements[0]!, /^CREATE TABLE `research_replan_generation_jobs`/);
  assert.equal(statements.filter((s) => /^ALTER TABLE/.test(s)).length, 5);
  assert.match(statements.at(-1)!, /^CREATE INDEX `replan_generation_claim_idx`/);
  assert.doesNotMatch(ddl, /\b(?:DROP|MODIFY|INSERT|DELETE FROM|UPDATE SET)\b/i);
  const journal = JSON.parse(read("backend/drizzle/meta/_journal.json"));
  assert.equal(journal.entries.length, 62);
  assert.equal(journal.entries[59].tag, "0059_research_replan_generation_jobs");
  assert.equal(journal.entries[60].tag, "0060_curvy_roland_deschain");
  assert.equal(journal.entries[61].tag, "0061_petite_gertrude_yorkes");
  for (const source of [58, 59, 60, 61, 62]) for (const applied of [58, 59, 60, 61, 62]) {
    assert.equal(releaseCountGate(release, source, applied).status, source === 62 && applied === 62 ? 0 : 1);
  }
  assert.equal(releaseCountGate(legacyRelease(), 58, 60).status, 1);
  assert.match(release, /\[ "\$application_table_count" = "106" \]/);
  assert.match(release, /\[ "\$total_table_count" = "107" \]/);
  assert.match(deploy, /\[ "\$\{TABLE_COUNT:-0\}" = "107" \]/);
});

test("0059 literal probe is identical in deploy/verify and checks exact columns, ordered indexes, FKs and enforced state", () => {
  const sql = probeSql(deploy, probeName);
  assert.equal(sql, probeSql(release, probeName));
  assert.doesNotMatch(sql, /(?:^|\n)\s*(?:update|insert|delete|alter|drop|create)\b/i);
  const table = JSON.parse(read("backend/drizzle/meta/0059_snapshot.json")).tables.research_replan_generation_jobs;
  for (const column of Object.keys(table.columns)) assert.ok(sql.includes(`'${column}'`), column);
  for (const name of [...Object.keys(table.indexes), ...Object.keys(table.foreignKeys), ...Object.keys(table.checkConstraint)]) {
    assert.ok(sql.includes(`'${name}'`), name);
  }
  for (const token of ["t.table_type='BASE TABLE' and t.engine='InnoDB'", "c.ordinal_position=e.pos and c.generation_expression=''",
    "binary c.column_type=binary e.typ", "<=> binary e.def", "c.is_nullable=e.nullable",
    "count(*)=e.arity", "r.delete_rule='RESTRICT' and r.update_rule='NO ACTION'",
    "r.unique_constraint_schema=database()", "binary r.unique_constraint_name=binary e.idx",
    "k.referenced_table_schema<>database()", "k.position_in_unique_constraint<>k.ordinal_position",
    "binary group_concat(k.column_name order by k.ordinal_position)=binary e.cols",
    "binary group_concat(k.referenced_column_name order by k.ordinal_position)=binary e.refs",
    "sub_part is not null or expression is not null or index_type<>'BTREE' or is_visible<>'YES' or collation<>'A'",
    "tc.constraint_type='CHECK' and tc.enforced='YES'", "tc.table_name='research_replan_generation_jobs'"]) assert.ok(sql.includes(token), token);
});

test("0059 CHECK normalization preserves literal case/spacing and logical operators", () => {
  const comparison = shellFunction(probeName).match(/and binary ((?:replace\()+cc\.check_clause,([\s\S]*?))\s*=binary "([^"]+)"/);
  assert.ok(comparison);
  const literal = '(?:0x[0-9a-f]+|\'(?:\'\'|[^\'])*\'|"(?:""|[^"])*")';
  const pair = new RegExp(`,?\\s*(${literal})\\s*,\\s*(${literal})\\s*\\)`, "g");
  const pairs = [...comparison[2]!.matchAll(pair)];
  assert.equal(comparison[2]!.replace(pair, "").trim(), "");
  assert.equal(pairs.length, (comparison[1]!.match(/replace\(/g) ?? []).length);
  const decode = (value: string) => value.startsWith("0x") ? Buffer.from(value.slice(2), "hex").toString("utf8")
    : value.slice(1, -1).replaceAll(value[0]!.repeat(2), value[0]!);
  const normalize = (value: string) => pairs.reduce((text, match) => text.replaceAll(decode(match[1]!), decode(match[2]!)), value);
  const expected = comparison[3]!;
  const columns = Object.keys(JSON.parse(read("backend/drizzle/meta/0059_snapshot.json")).tables.research_replan_generation_jobs.columns);
  for (const qualified of [false, true]) for (const charset of ["", "_utf8mb3", "_utf8mb4"]) {
    let metadata = expected.replace(/\b[a-z_]+\b/g, (word) => columns.includes(word)
      ? `${qualified ? '`research_replan_generation_jobs`.' : ""}\`${word}\`` : word);
    metadata = metadata.replace(/'([^']+)'/g, `${charset}'$1'`);
    for (const escaped of [false, true]) {
      const actual = escaped ? metadata.replaceAll("'", "\\'") : metadata;
      assert.equal(normalize(actual), expected);
      for (const [before, after] of [["running", "RUNNING"], ["running", "run ning"], ["running", "run`ning"],
        [">=", ">"], [" = 3", " = 4"], [" and ", " or "], ["is not null", "is null"], ["<> 'queued'", "= 'queued'"]]) {
        const drift = actual.replace(before!, after!);
        if (drift !== actual) assert.notEqual(normalize(drift), expected, `${before} -> ${after}`);
      }
    }
  }
  assert.doesNotMatch(comparison[1]!, /regexp_replace|lower\(/i);
});

test("0059 checks run before backup, before DDL, on failure and after migration", () => {
  const calls = [...deploy.matchAll(new RegExp(`^ {0,2}${guardName}$`, "gm"))].map((m) => m.index!);
  assert.equal(calls.length, 4);
  const backup = deploy.indexOf("if MIGRATION_BACKUP_OUTPUT=");
  const build = deploy.indexOf("compose --profile tools build migrate ops");
  const ddl = deploy.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
  const failed = deploy.indexOf('die "数据库迁移命令失败。');
  assert.ok(calls[0]! < backup && calls[1]! > build && calls[1]! < ddl);
  assert.ok(calls[2]! > ddl && calls[2]! < failed && calls[3]! > failed && calls[3]! < deploy.indexOf("\nTABLE_COUNT="));
  assert.equal((deploy.match(/abort_partial_research_replan_operation_migration\n\s*abort_partial_research_replan_generation_migration/g) ?? []).length, 4);
});

test("0059 incomplete and complete-but-unjournaled DDL blocks rollback; only legacy absence or final shape passes", () => {
  for (const ledger of [0, 59, 60, 61]) for (let artifacts = 0; artifacts <= 49; artifacts++) {
    const accepted = ledger < 60 ? artifacts === 0 : artifacts === 49;
    const result = generationGuard(ledger, artifacts);
    assert.equal(result.status, accepted ? 0 : 1, `${ledger}/${artifacts}: ${result.stderr}`);
    assert.equal(result.stdout, accepted ? "ACCEPTED" : "ROLLBACK_BLOCKED");
  }
  for (const ledger of [59, 60]) {
    for (const artifacts of ["", " ", "00", "049", "50", "-1", "1.5", "0\n0", "49\n49", "unknown"]) {
      assert.equal(generationGuard(ledger, artifacts).stdout, "ROLLBACK_BLOCKED");
    }
    for (const [probeStatus, ledgerStatus] of [[1, 0], [0, 1]]) for (const artifacts of [0, 49]) {
      assert.equal(generationGuard(ledger, artifacts, probeStatus, ledgerStatus).stdout, "ROLLBACK_BLOCKED");
    }
  }
  for (const ledger of ["", "059", "60\n60", "unknown", "999999999999999999999999999999999999"]) {
    assert.equal(generationGuard(ledger, 49).stdout, "ROLLBACK_BLOCKED");
  }
});

test("0059 release verification rejects missing artifacts, malformed counts and failed queries", () => {
  const gate = release.match(/^research_replan_generation_shape=[\s\S]*?^pass [^\n]*/m)?.[0];
  assert.ok(gate);
  for (const count of [...Array.from({ length: 51 }, (_, i) => String(i)), "", "049", "49\n49"]) {
    for (const status of [0, 1]) {
      const result = shell(`test_count="$1"; test_status="$2"
compose() { printf '%s' "$test_count"; return "$test_status"; }
fail() { exit 1; }
pass() { printf 'ACCEPTED'; }
${shellFunction(probeName, release)}
${gate}`, count, String(status));
      assert.equal(result.status, count === "49" && status === 0 ? 0 : 1);
    }
  }
});

test("59-to-60 failed migration leaves all writers stopped without restarting old images", () => {
  for (const [current, entered, partial] of [["59", "1", "0"], ["60", "1", "0"], ["", "1", "0"], ["59", "0", "1"]]) {
    const result = shell(`source deploy/lib/release-safety.sh
exec 3>&1
test_current="$1"
ROLLBACK_MIGRATION_WINDOW_ENTERED="$2"
ROLLBACK_PREEXISTING_PARTIAL="$3"
ROLLBACK_MIGRATION_LEDGER_COUNT=59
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

test("0059 head assertions include graph's actual migration hash input and current backup fixture", () => {
  const graph = read("backend/tests/graph-update-tasks-migration.integration.test.ts");
  assert.match(graph, /const currentMigrationFile = join\(migrationsDirectory, "0059_research_replan_generation_jobs.sql"\)/);
  assert.match(graph, /update\(await readFile\(currentMigrationFile\)\)/);
  assert.match(graph, /ledger\.length, 62/);
  assert.match(graph, /ledger\[59\]/);
  const backup = read("backend/tests/fixtures/backup-restore-fixture.ts");
  assert.match(backup, /sourceMigrations: 62/);
  assert.match(backup, /Number\(this.manifest.migration_count\), 62/);
});
