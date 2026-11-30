import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const deploy = read("deploy/一键部署.sh");
const release = read("deploy/verify-release.sh");
const library = path.join(root, "deploy/lib/release-safety.sh");
const probeName = "research_replan_scope_migration_artifact_count";
const guardName = "abort_partial_research_replan_scope_migration";

function shellFunction(name: string, script = deploy) {
  const body = script.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(body, `Missing function ${name}`);
  return body;
}

// Execute extracted functions only, with no deployment entrypoint or external services.
function shell(body: string, ...args: string[]) {
  return spawnSync("bash", ["-c", `set -euo pipefail
docker() { printf 'UNEXPECTED_DOCKER' >&2; exit 99; }
${body}`, "replan-deploy-test", ...args], {
    cwd: root, encoding: "utf8", timeout: 5_000, env: { PATH: process.env.PATH }
  });
}

function guard(ledger: string, artifacts: string, probeStatus = 0, ledgerStatus = 0) {
  return shell(`source "$1"
test_ledger="$2"; test_artifacts="$3"; test_probe_status="$4"; test_ledger_status="$5"
ROLLBACK_PREEXISTING_PARTIAL=0
MIGRATION_BACKUP_REF=test-backup
compose() { printf '%s' "$test_artifacts"; return "$test_probe_status"; }
migration_ledger_count_strict() { printf '%s' "$test_ledger"; return "$test_ledger_status"; }
die() {
  printf '%s' "$1" >&2
  if rollback_database_is_unchanged "$test_ledger" "$test_ledger" 0 1 "$ROLLBACK_PREEXISTING_PARTIAL"; then
    printf 'UNSAFE_ROLLBACK'
  else
    printf 'ROLLBACK_BLOCKED'
  fi
  exit 1
}
${["partial_migration_die", "assert_migration_artifact_state", probeName, guardName].map((name) => shellFunction(name)).join("\n")}
${guardName}
printf 'ACCEPTED'`, library, ledger, artifacts, String(probeStatus), String(ledgerStatus));
}

test("0057 shares its read-only probe across deployment and verification at all four 0056 checkpoints", () => {
  const probe = shellFunction(probeName);
  assert.equal(shellFunction(probeName, release), probe
    .replace('mysql -uroot -p"$MYSQL_ROOT_PASSWORD"', 'mysql -usubject_agent -p"$MYSQL_PASSWORD"'));
  const calls = [...deploy.matchAll(new RegExp(`^ {0,2}${guardName}$`, "gm"))].map((match) => match.index!);
  assert.equal(calls.length, 4);
  const ddl = deploy.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
  const failed = deploy.indexOf('die "数据库迁移命令失败。');
  assert.ok(calls[0]! < deploy.indexOf("if MIGRATION_BACKUP_OUTPUT="));
  assert.ok(calls[1]! > deploy.indexOf("compose --profile tools build migrate ops") && calls[1]! < ddl);
  assert.ok(calls[2]! > ddl && calls[2]! < failed);
  assert.ok(calls[3]! > failed && calls[3]! < deploy.indexOf("\nTABLE_COUNT="));
  assert.equal((deploy.match(/abort_partial_research_embedding_space_migration\n *abort_partial_research_replan_scope_migration/g) ?? []).length, 4);
  assert.match(shellFunction(guardName), /assert_migration_artifact_state "\$ledger_count" 58 "\$artifacts" 6/);

  for (const script of [deploy, release]) {
    const body = shellFunction(probeName, script);
    const query = body.match(/<<'SQL'\n([\s\S]*?)\nSQL/)?.[1];
    assert.ok(query);
    assert.doesNotMatch(query, /\b(update|insert|delete|alter|drop|create)\b/i);
    const result = shell(`exec 3>&1
compose() {
  [ "$#" = 8 ] && [ "$1" = exec ] && [ "$2" = -T ] && [ "$3" = mysql ]
  [ "$4" = sh ] && [ "$5" = -c ] && [ "$7" = sh ]
  printf '%s' "$8" >&3
  printf '6'
}
${body}
${probeName}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, query + "6", "Pass SQL as one literal positional argument");
  }
});

test("0057 SQL contract keeps legacy rows and probes presence separately from exact shape", () => {
  const migration = read("backend/drizzle/0057_agent_run_replan_scope.sql").replace(/^--.*$/gm, "");
  assert.equal((migration.match(/\bALTER TABLE\b/g) ?? []).length, 1);
  assert.equal((migration.match(/;/g) ?? []).length, 1);
  assert.match(migration, /ADD `scope` enum\('node','plan'\) DEFAULT 'node' NOT NULL/);
  assert.match(migration, /MODIFY COLUMN `target_node_key` varchar\(64\),/);
  assert.match(migration, /ADD CONSTRAINT `agent_run_replans_scope_target_chk` CHECK/);
  assert.doesNotMatch(migration, /\b(update|insert|delete|drop|create)\b/i);
  const probe = shellFunction(probeName);
  for (const token of [
    "and table_name='agent_run_replans' and column_name='scope')",
    'binary column_type=binary "enum(\'node\',\'plan\')" and is_nullable=\'NO\'',
    "binary column_default=binary 'node' and extra='' and generation_expression=''",
    "t.table_name='agent_run_replans' and not exists (",
    "binary c.column_type=binary 'varchar(64)' and c.is_nullable='NO'",
    "c.column_default is null and c.extra='' and c.generation_expression=''",
    "binary column_type=binary 'varchar(64)' and is_nullable='YES'",
    "column_default is null and extra='' and generation_expression=''",
    "+ exists(select 1 from information_schema.table_constraints where constraint_schema=database()",
    "tc.table_schema=database() and tc.constraint_schema=database() and tc.table_name='agent_run_replans'",
    "tc.constraint_name='agent_run_replans_scope_target_chk' and tc.constraint_type='CHECK' and tc.enforced='YES'",
    "named.constraint_name='agent_run_replans_scope_target_chk')=1",
    '=binary "(((scope = \'node\') and (target_node_key is not null)) or ((scope = \'plan\') and (target_node_key is null)))"'
  ]) assert.ok(probe.includes(token), token);
  assert.doesNotMatch(probe, /regexp_replace|lower\(cc\.check_clause\)/i,
    "Do not normalize a changed string literal or weaken the CHECK expression");
  assert.match(release, /\[ "\$application_table_count" = "106" \]/);
  assert.match(release, /\[ "\$total_table_count" = "107" \]/);
});

test("0057 CHECK comparison accepts actual escaped MySQL metadata without accepting logical drift", () => {
  // Evaluate only the literal REPLACE chain extracted from production SQL; no SQL server is used.
  const comparison = shellFunction(probeName).match(/and binary ((?:replace\()+cc\.check_clause,([\s\S]*?))\s*=binary "([^"]+)"/);
  assert.ok(comparison);
  const literal = '(?:0x[0-9a-f]+|\'(?:\'\'|[^\'])*\'|"(?:""|[^"])*")';
  const pair = new RegExp(`,?\\s*(${literal})\\s*,\\s*(${literal})\\s*\\)`, "g");
  const argumentsText = comparison[2]!;
  const pairs = [...argumentsText.matchAll(pair)];
  assert.equal(argumentsText.replace(pair, "").trim(), "", "Every replacement must be evaluated");
  assert.equal(pairs.length, (comparison[1]!.match(/replace\(/g) ?? []).length);
  const decode = (value: string) => {
    if (value.startsWith("0x")) return Buffer.from(value.slice(2), "hex").toString("utf8");
    assert.ok(!value.includes("\\"), "SQL literals must work with and without NO_BACKSLASH_ESCAPES");
    return value.slice(1, -1).replaceAll(value[0]!.repeat(2), value[0]!);
  };
  const replacements = pairs.map((match) => [decode(match[1]!), decode(match[2]!)] as const);
  assert.deepEqual(replacements[0], ["\\'", "'"]);
  const accepts = (clause: string) => replacements.reduce((value, [from, to]) => value.replaceAll(from, to), clause) === comparison[3];
  const actual = "(((`scope` = _utf8mb4\\'node\\') and (`target_node_key` is not null)) or ((`scope` = _utf8mb4\\'plan\\') and (`target_node_key` is null)))";
  for (const charset of ["_utf8mb4", "_utf8mb3", ""]) {
    const escaped = actual.replaceAll("_utf8mb4", charset);
    for (const clause of [escaped, escaped.replaceAll("\\'", "'")]) {
      assert.equal(accepts(clause), true, clause);
      assert.equal(accepts(clause.replaceAll("`scope`", "`agent_run_replans`.`scope`")
        .replaceAll("`target_node_key`", "`agent_run_replans`.`target_node_key`")), true);
    }
  }
  for (const drift of [
    actual.replace(" is not null", " is null"), actual.replace(" is null", " is not null"),
    actual.replace(" or ", " and "), `${actual} or (1 = 1)`,
    actual.replace("node", "NODE"), actual.replace("node", "n ode"), actual.replace("node", "no\\de"),
    actual.replaceAll("`scope`", "`other_scope`"), actual.replaceAll("\\'", "\\\\'"),
    "(1 = 1)"
  ]) assert.equal(accepts(drift), false, drift);
});

test("0057 guard accepts legacy/final states and blocks every partial or uncommitted artifact count", () => {
  for (const ledger of [0, 57, 58, 59]) {
    for (let artifacts = 0; artifacts <= 6; artifacts++) {
      const accepted = ledger < 58 ? artifacts === 0 : artifacts === 6;
      const result = guard(String(ledger), String(artifacts));
      assert.equal(result.status, accepted ? 0 : 1, `${ledger}/${artifacts}: ${result.stderr}`);
      assert.equal(result.stdout, accepted ? "ACCEPTED" : "ROLLBACK_BLOCKED");
    }
  }
});

test("0057 malformed output and failed queries cannot masquerade as legacy absence or complete DDL", () => {
  for (const ledger of ["57", "58"]) {
    for (const artifacts of ["", " ", "unavailable", "-1", "1.5", "0\n0", "6\n6", "0\t0", " 6", "06", "7"]) {
      const result = guard(ledger, artifacts);
      assert.equal(result.status, 1, `${ledger}/${JSON.stringify(artifacts)}: ${result.stderr}`);
      assert.equal(result.stdout, "ROLLBACK_BLOCKED");
    }
    for (const artifacts of ["", "0", "6"]) {
      for (const [probeStatus, ledgerStatus] of [[1, 0], [0, 1]]) {
        const result = guard(ledger, artifacts, probeStatus, ledgerStatus);
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "ROLLBACK_BLOCKED");
      }
    }
  }
});

test("current release gate requires exactly 62 source/applied migrations and all six scope artifacts", () => {
  const countGate = release.slice(release.indexOf('[ "$expected_migrations" ='), release.indexOf('expected_hashes='));
  assert.ok(countGate.includes('applied_migrations="$(compose'));
  for (const source of ["58", "59", "60", "61", "62"]) {
    for (const applied of ["58", "59", "60", "61", "62", ""]) {
      const result = shell(`expected_migrations="$1"; test_applied="$2"
fail() { exit 1; }
compose() { printf '%s' "$test_applied"; }
${countGate}`, source, applied);
      assert.equal(result.status, source === "62" && applied === "62" ? 0 : 1, `${source}/${applied}`);
    }
  }
  const gate = release.match(/^research_replan_scope_shape=[\s\S]*?^pass [^\n]*/m)?.[0];
  assert.ok(gate);
  for (const artifacts of ["0", "1", "2", "3", "4", "5", "6", "7", "", "06", "6\n6"]) {
    for (const status of [0, 1]) {
      const result = shell(`test_artifacts="$1"; test_status="$2"
compose() { printf '%s' "$test_artifacts"; return "$test_status"; }
fail() { exit 1; }
pass() { printf 'ACCEPTED'; }
${shellFunction(probeName, release)}
${gate}`, artifacts, String(status));
      const accepted = artifacts === "6" && status === 0;
      assert.equal(result.status, accepted ? 0 : 1, `${JSON.stringify(artifacts)}/${status}`);
      assert.equal(result.stdout, accepted ? "ACCEPTED" : "");
    }
  }
});

test("the actual 57-migration prefix upgrades to 58 while rewritten history is rejected", () => {
  const journal = JSON.parse(read("backend/drizzle/meta/_journal.json")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.slice(0, 58);
  assert.equal(journal.entries.length, 58);
  assert.equal(journal.entries.at(-1)?.tag, "0057_agent_run_replan_scope");
  const hashes = journal.entries.map(({ tag }) => createHash("sha256").update(read(`backend/drizzle/${tag}.sql`)).digest("hex"));
  for (const [count, applied, expected] of [
    [57, hashes.slice(0, 57), "PENDING"], [58, hashes, "NOOP"],
    [57, [...hashes.slice(0, 56), "0".repeat(64)], ""]
  ] as const) {
    const result = shell('source "$1"; classify_migration_plan 58 "$2" "$3" "$4"',
      library, String(count), hashes.join("\n"), applied.join("\n"));
    assert.equal(result.status, expected ? 0 : 1, result.stderr);
    assert.equal(result.stdout, expected);
  }
});

test("failed 57-to-58 DDL and preexisting drift stop all application services without starting old images", () => {
  for (const [current, entered, partial] of [["57", "1", "0"], ["58", "1", "0"], ["", "1", "0"], ["57", "0", "1"]]) {
    const result = shell(`source "$1"
exec 3>&1
test_current="$2"
ROLLBACK_MIGRATION_WINDOW_ENTERED="$3"
ROLLBACK_PREEXISTING_PARTIAL="$4"
ROLLBACK_MIGRATION_LEDGER_COUNT=57
ROLLBACK_PENDING_MIGRATIONS=1
ROLLBACK_DONE=0
ROLLBACK_BACKEND=old-backend
ROLLBACK_PRODUCT_BATCH_RUN_COUNT=0
ROLLBACK_NEW_APPLICATION_STARTED=0
warn() { :; }
compose() { printf '%s\n' "$*" >&3; [ "$1" = stop ]; }
docker() { [ "$1 $2" = 'image inspect' ] || { printf 'UNSAFE_DOCKER' >&3; return 99; }; printf 'old-image'; }
migration_ledger_count_strict() { printf '%s' "$test_current"; }
publication_database_state_strict() { printf 'compatible'; }
publication_protocol_for_image() { printf 'V1'; }
publication_rollback_is_compatible() { return 0; }
publication_service_is_stopped() { return 0; }
persist_forward_fix_evidence() { printf 'FORWARD_FIX:%s\n' "$1" >&3; }
rollback_startup_failed() { printf 'STOP_FAILED' >&3; }
${shellFunction("stop_application_services_fail_closed")}
${shellFunction("restore_rollback_images")}
restore_rollback_images
printf 'SCOPE:%s' "$ROLLBACK_APPLICATION_SCOPE"`, library, current!, entered!, partial!);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SCOPE:FAIL_CLOSED$/);
    assert.ok(result.stdout.includes(`FORWARD_FIX:${current}\n`));
    assert.doesNotMatch(result.stdout, /UNSAFE|STOP_FAILED|\b(start|up|tag)\b/);
    for (const service of ["frontend", "backend", "ingestion-worker", "index-worker", "summary-worker", "revision-worker",
      "eval-worker", "graph-update-worker", "word-worker", "image-worker", "image-sanitizer"]) {
      assert.equal(result.stdout.split("\n").filter((line) => line === `stop ${service}`).length, 2, service);
    }
  }
});
