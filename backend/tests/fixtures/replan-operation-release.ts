import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const root = resolve(import.meta.dirname, "../../..");
export const deploy = readFileSync(resolve(root, "deploy/一键部署.sh"), "utf8");
export const release = readFileSync(resolve(root, "deploy/verify-release.sh"), "utf8");
export const probeName = "research_replan_operation_migration_artifact_count";
export const guardName = "abort_partial_research_replan_operation_migration";

export function shellFunction(name: string, script = deploy) {
  const body = script.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(body, `Missing function ${name}`);
  return body;
}

export function shell(body: string, ...args: string[]) {
  return spawnSync("bash", ["-c", `set -euo pipefail\ndocker() { exit 99; }\n${body}`, "operation-test", ...args], {
    cwd: root, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH }
  });
}

export function probeSql(script = deploy, name = probeName) {
  const result = shell(`exec 3>&1
compose() { printf '%s' "\${@: -1}" >&3; printf '0'; }
${shellFunction(name, script)}
${name} >/dev/null`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^select\s/);
  return result.stdout;
}

export function guard(ledger: string | number, artifacts: string | number, probeStatus = 0, ledgerStatus = 0) {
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

export function releaseCountGate(script: string, source: number, applied: number) {
  const start = script.indexOf('[ "$expected_migrations" =');
  assert.ok(start >= 0, "Missing release migration count gate");
  const end = script.indexOf("expected_hashes=", start);
  const countGate = script.slice(start, end < 0 ? script.length : end);
  assert.ok(countGate.includes('applied_migrations="$(compose'));
  return shell(`expected_migrations="$1"; test_applied="$2"
fail() { exit 1; }
compose() { printf '%s' "$test_applied"; }
${countGate}`, String(source), String(applied));
}

export function legacyRelease() {
  // Exact historical lines, captured during development; source exports need no Git history.
  const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, "replan-release-count-gate.e8d0082.json"), "utf8"));
  assert.equal(fixture.source.commit, "e8d0082988cad52dc89e1bbcb7ce84a053ae9a66");
  assert.equal(fixture.sha256, "6275d1bd03582e8971acc0f98069e71acd529e85a3a9036a9100851f43c9f0e3");
  assert.equal(createHash("sha256").update(fixture.script).digest("hex"), fixture.sha256,
    "The archived count gate must preserve the original bytes");
  return fixture.script;
}
