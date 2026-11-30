import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { unlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const library = path.join(root, "deploy/lib/release-safety.sh");
const deployScript = readFileSync(path.join(root, "deploy/一键部署.sh"), "utf8");
const publicationSafety = readFileSync(path.join(root, "deploy/lib/publication-safety.sh"), "utf8");
const releaseVerifier = readFileSync(path.join(root, "deploy/verify-release.sh"), "utf8");

function decision(snapshot: string, current: string, windowEntered: 0 | 1, pending: 0 | 1, preexistingPartial: 0 | 1 = 0) {
  return spawnSync("bash", ["-c", 'source "$1"; rollback_database_is_unchanged "$2" "$3" "$4" "$5" "$6"', "bash", library, snapshot, current, String(windowEntered), String(pending), String(preexistingPartial)], {
    cwd: root,
    encoding: "utf8"
  }).status === 0;
}

function migrationPlan(sourceCount: number, ledgerCount: number, sourceHashes: string, appliedHashes: string) {
  return spawnSync("bash", ["-c", 'source "$1"; classify_migration_plan "$2" "$3" "$4" "$5"', "bash", library,
    String(sourceCount), String(ledgerCount), sourceHashes, appliedHashes], { cwd: root, encoding: "utf8" });
}

function sourceCommitBound(deploySourceCommit: string, runtimeSourceCommit: string) {
  return spawnSync("bash", ["-c", 'source "$1"; release_source_commit_is_bound "$2" "$3"', "bash", library,
    deploySourceCommit, runtimeSourceCommit], { cwd: root, encoding: "utf8" });
}

function writerQuiesceScope(plan: string) {
  return spawnSync("bash", ["-c", 'source "$1"; release_writer_quiesce_scope "$2"', "bash", library, plan], {
    cwd: root,
    encoding: "utf8"
  });
}

function runtimeIdentityBound(values: string[]) {
  return spawnSync("bash", ["-c", 'source "$1"; shift; release_runtime_identity_is_bound "$@"', "bash", library, ...values], {
    cwd: root,
    encoding: "utf8"
  });
}

function applicationRollbackScope(databaseUnchanged: 0 | 1, newApplicationStarted: 0 | 1, snapshotCount: string, currentCount: string) {
  return spawnSync("bash", ["-c", 'source "$1"; classify_application_rollback_scope "$2" "$3" "$4" "$5"', "bash", library,
    String(databaseUnchanged), String(newApplicationStarted), snapshotCount, currentCount], { cwd: root, encoding: "utf8" });
}

test("发布回滚只在 DDL 窗口外或可信 no-op 迁移时恢复旧应用", () => {
  assert.equal(decision("", "", 0, 0), true, "构建失败发生在 DDL 前，不应停掉旧站");
  assert.equal(decision("37", "37", 0, 1), true, "备份失败仍在 DDL 前，不应停掉旧站");
  assert.equal(decision("39", "39", 1, 0), true, "源码与数据库同头的 no-op migrate 可以恢复旧镜像");
  assert.equal(decision("37", "37", 1, 1), false, "ALTER 已开始但账本未写入必须 fail-closed");
  assert.equal(decision("37", "39", 1, 1), false, "迁移完整前滚后禁止旧镜像读取新 schema");
  assert.equal(decision("37", "", 1, 1), false, "迁移窗口内无法读取账本不得猜测安全");
  assert.equal(decision("37", "37", 0, 1, 1), false, "部署前已存在半迁移时不得恢复旧应用");
});

test("部署只接受生产账本为源码迁移哈希完整前缀，并区分 NOOP/PENDING", () => {
  const source = ["a".repeat(64), "b".repeat(64), "c".repeat(64)].join("\n");
  const noop = migrationPlan(3, 3, source, source);
  assert.equal(noop.status, 0);
  assert.equal(noop.stdout, "NOOP");
  const pending = migrationPlan(3, 2, source, ["a".repeat(64), "b".repeat(64)].join("\n"));
  assert.equal(pending.status, 0);
  assert.equal(pending.stdout, "PENDING");
  assert.notEqual(migrationPlan(3, 3, source, ["a".repeat(64), "x".repeat(64), "c".repeat(64)].join("\n")).status, 0);
  assert.notEqual(migrationPlan(3, 2, source, ["x".repeat(64), "b".repeat(64)].join("\n")).status, 0);
  assert.notEqual(migrationPlan(2, 3, source, source).status, 0);
  assert.notEqual(migrationPlan(3, 1, source, "").status, 0);
});

test("部署源码提交必须由本次发布显式绑定到运行身份", () => {
  const commit = "a".repeat(40);
  assert.equal(sourceCommitBound(commit, commit).status, 0);
  assert.notEqual(sourceCommitBound(commit, "b".repeat(40)).status, 0, "不得复用上一次发布的 commit 身份");
  assert.notEqual(sourceCommitBound(commit.toUpperCase(), commit.toUpperCase()).status, 0);
  assert.notEqual(sourceCommitBound(commit.slice(1), commit.slice(1)).status, 0);
});

test("no-op 与待迁移发布都先暂停旧 eval-worker", () => {
  const noop = writerQuiesceScope("NOOP");
  assert.equal(noop.status, 0);
  assert.equal(noop.stdout, "eval-worker");
  const pending = writerQuiesceScope("PENDING");
  assert.equal(pending.status, 0);
  assert.equal(pending.stdout, "eval-worker backend");
  assert.notEqual(writerQuiesceScope("UNKNOWN").status, 0);
});

test("首次产品 batch 落账后的整体验收失败必须全应用 fail-closed", () => {
  assert.equal(applicationRollbackScope(0, 1, "0", "1").stdout, "FAIL_CLOSED", "schema 变化优先 fail-closed");
  assert.equal(applicationRollbackScope(1, 0, "", "").stdout, "FULL", "新应用启动前保持既有完整回滚");
  assert.equal(applicationRollbackScope(1, 1, "0", "0").stdout, "FULL");
  assert.equal(applicationRollbackScope(1, 1, "0", "1").stdout, "FAIL_CLOSED");
  assert.equal(applicationRollbackScope(1, 1, "0", "120").stdout, "FAIL_CLOSED");
  assert.equal(applicationRollbackScope(1, 1, "4", "5").stdout, "FULL", "旧镜像已支持 batch 时保持兼容回滚");
  assert.equal(applicationRollbackScope(1, 1, "4", "unknown").stdout, "FAIL_CLOSED");
  assert.equal(applicationRollbackScope(1, 1, "4", "3").stdout, "FAIL_CLOSED");
});

test("backend 与 eval-worker 三元身份必须绑定同一实际镜像", () => {
  const source = "a".repeat(40);
  const migration = "0050_research_eval_management_index";
  const image = `sha256:${"b".repeat(64)}`;
  const valid = [source, migration, image, source, migration, image, image, source, migration, image, image];
  assert.equal(runtimeIdentityBound(valid).status, 0);
  for (const index of [3, 4, 5, 6, 7, 8, 9, 10]) {
    const mismatched = [...valid];
    mismatched[index] = index === 4 || index === 8 ? "0049_wrong" : index === 3 || index === 7 ? "c".repeat(40) : `sha256:${"d".repeat(64)}`;
    assert.notEqual(runtimeIdentityBound(mismatched).status, 0, `身份字段 ${index} 漂移时必须拒绝`);
  }
});

test("部署互斥锁只允许一个发布进程进入", async (t) => {
  const lockFile = path.join(tmpdir(), `subject-agent-deploy-lock-test-${process.pid}`);
  const first = spawn("bash", ["-c", 'source "$1"; acquire_release_lock "$2"; printf "locked\\n"; read -r _', "bash", library, lockFile], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(() => {
    first.stdin.end("done\n");
    void unlink(lockFile).catch(() => undefined);
  });
  await new Promise<void>((resolve, reject) => {
    first.once("error", reject);
    first.stdout.once("data", (chunk) => String(chunk).includes("locked") ? resolve() : reject(new Error("首个发布进程未取得锁")));
  });
  const second = spawnSync("bash", ["-c", 'source "$1"; acquire_release_lock "$2"', "bash", library, lockFile], {
    cwd: root,
    encoding: "utf8"
  });
  assert.notEqual(second.status, 0, "第二个并发发布进程必须被拒绝");
});

test("回滚的镜像、配置、启动、健康和停站失败都显式传播且保留 fail-closed 语义", () => {
  assert.doesNotMatch(deployScript, /compose up[^\n]*\|\| rollback_startup_failed/);
  assert.match(deployScript, /if ! docker tag "\$ROLLBACK_BACKEND" "\$BACKEND_IMAGE"; then rollback_startup_failed; return 1; fi/);
  assert.match(deployScript, /if ! docker tag "\$ROLLBACK_FRONTEND" "\$FRONTEND_IMAGE"; then rollback_startup_failed; return 1; fi/);
  assert.match(deployScript, /if ! docker tag "\$ROLLBACK_WORD_WORKER" "\$WORD_WORKER_IMAGE"; then rollback_startup_failed; return 1; fi/);
  assert.match(deployScript, /if ! docker tag "\$ROLLBACK_IMAGE_SANITIZER" "\$IMAGE_SANITIZER_IMAGE"; then rollback_startup_failed; return 1; fi/);
  assert.match(deployScript, /if ! cp "\$ROLLBACK_SEARXNG_SETTINGS" deploy\/searxng\/settings\.yml; then rollback_startup_failed; return 1; fi/);
  assert.match(deployScript, /if \[ "\$rollback_ready" -ne 1 \]; then\s+rollback_startup_failed\s+return 1/);
  assert.match(deployScript, /stop_application_services_fail_closed\(\)/);
  const stopServices = deployFunction("stop_application_services_fail_closed");
  assert.match(stopServices, /application_services=\(frontend backend ingestion-worker/);
  assert.match(stopServices, /if ! compose stop "\$service"[^\n]*then failed=1/);
  assert.match(stopServices, /if ! publication_service_is_stopped "\$service"; then failed=1/);
  assert.match(deployScript, /source deploy\/lib\/publication-safety\.sh/);
  assert.match(publicationSafety, /compose ps -a -q/);
  assert.match(publicationSafety, /case "\$state" in exited\|created\|dead\) ;; \*\) return 1/);
  assert.match(deployScript, /ROLLBACK_EVAL_RESTORED=0/);
  assert.match(deployScript, /ROLLBACK_EVAL_RESTORED=1/);
  assert.match(deployScript, /eval-worker 按 fail-closed 保持停止，不能宣称十四个服务完整恢复/);
  assert.match(deployScript, /if \[ "\$ROLLBACK_EVAL_RESTORED" -eq 1 \]; then[\s\S]*?已完整恢复部署前镜像/);
  assert.match(deployScript, /部署前网站已恢复，但 eval-worker 因旧版缺少可信发布身份保持停止/);
});

test("部署脚本接入源码、writer 切换与首次产品 batch 回滚门", () => {
  assert.match(deployScript, /release_source_commit_is_bound "\$DEPLOY_SOURCE_COMMIT" "\$RUNTIME_SOURCE_COMMIT"/);
  assert.match(deployScript, /RESEARCH_EVAL_SOURCE_COMMIT="\$DEPLOY_SOURCE_COMMIT"/);
  assert.doesNotMatch(deployScript, /\[ -s "\$ROLLBACK_STATE_DIR\/source-commit-current" \]/, "不得读取上一次发布身份作为本次源码提交");
  assert.match(deployScript, /ROLLBACK_PRODUCT_BATCH_RUN_COUNT="\$\(product_batch_run_count_strict \|\| true\)"/);
  assert.match(deployScript, /release_writer_quiesce_scope "\$MIGRATION_PLAN"/);
  assert.match(deployScript, /compose stop "\$\{writer_quiesce_services\[@\]\}"/);
  assert.match(deployScript, /ROLLBACK_NEW_APPLICATION_STARTED=1\s+if ! compose start "\$\{application_internal_services\[@\]\}"/);
  assert.match(deployScript, /classify_application_rollback_scope/);
  assert.doesNotMatch(deployScript, /restore_frontend_only_after_product_batch/, "首次 batch 后不得公开未验收的新 backend/workers");
  assert.match(deployScript, /if \[ "\$ROLLBACK_APPLICATION_SCOPE" = "FAIL_CLOSED" \]; then[\s\S]*?stop_application_services_fail_closed/);
  assert.match(deployScript, /persist_forward_fix_evidence "\$current_migration_ledger_count" "\$current_product_batch_run_count"/);
  assert.match(deployScript, /"\$ROLLBACK_STATE_DIR\/forward-fix-required"/);
});

test("0052 OpenAlex 迁移门禁使用编号加一阈值并在迁移前后重复核验", () => {
  for (const script of [releaseVerifier, deployScript]) {
    assert.match(script, /resources_external_identity_uidx/);
    assert.match(script, /group by index_name having count\(\*\)=2/);
    assert.match(script, /group_concat\(column_name order by seq_in_index separator 0x2c\)=0x/);
  }
  assert.match(deployScript, /assert_migration_artifact_state "\$ledger_count" 53 "\$artifacts" 5 "0052 OpenAlex 外部资源来源血缘"/);
  assert.equal((deployScript.match(/^\s{0,2}abort_partial_open_academic_resource_provenance_migration\s*$/gm) ?? []).length, 3);
  const initialCheck = deployScript.indexOf("\nabort_partial_open_academic_resource_provenance_migration\n");
  const secondCheck = deployScript.indexOf("\nabort_partial_open_academic_resource_provenance_migration\n", initialCheck + 1);
  const ddlWindow = deployScript.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
  const failureCheck = deployScript.indexOf("\n  abort_partial_open_academic_resource_provenance_migration\n");
  assert.ok(initialCheck < deployScript.indexOf("if MIGRATION_BACKUP_OUTPUT="));
  assert.ok(secondCheck > deployScript.indexOf("compose --profile tools build migrate ops"));
  assert.ok(secondCheck < ddlWindow && failureCheck > ddlWindow);
  for (const match of deployScript.matchAll(/assert_migration_artifact_state "\$ledger_count" (\d+) "\$artifacts" \d+ "(\d{4}) /g)) {
    assert.equal(Number(match[1]), Number(match[2]) + 1, `${match[2]} 阈值必须为编号加一`);
  }
});

function deployFunction(name: string, script = deployScript) {
  const body = script.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(body, `Missing deployment function: ${name}`);
  return body;
}

function migrationGuard(migration: "open_academic_resource_provenance" | "metadata_import_batches" | "graph_update_tasks" | "research_index_jobs" | "research_embedding_space", ledger: string, artifacts: string, probeStatus = 0, ledgerStatus = 0) {
  // Extract only the guard functions. Never source the deployment entrypoint or call Docker/MySQL.
  const functions = ["partial_migration_die", "assert_migration_artifact_state",
    `${migration}_migration_artifact_count`, `abort_partial_${migration}_migration`]
    .map((name) => deployFunction(name)).join("\n");
  return spawnSync("bash", ["-c", `set -euo pipefail
source "$1"
test_ledger="$2"; test_artifacts="$3"; test_probe_status="$4"; test_ledger_status="$5"
ROLLBACK_PREEXISTING_PARTIAL=0
MIGRATION_BACKUP_REF=test-backup
docker() { exit 99; }
compose() { printf '%s' "$test_artifacts"; return "$test_probe_status"; }
migration_ledger_count_strict() { printf '%s' "$test_ledger"; return "$test_ledger_status"; }
die() {
  printf '%s\n' "$1" >&2
  if rollback_database_is_unchanged "$test_ledger" "$test_ledger" 0 1 "$ROLLBACK_PREEXISTING_PARTIAL"; then
    printf 'UNSAFE_ROLLBACK'
  else
    printf 'ROLLBACK_BLOCKED'
  fi
  exit 1
}
${functions}
abort_partial_${migration}_migration
printf 'ACCEPTED'
`, "bash", library, ledger, artifacts, String(probeStatus), String(ledgerStatus)], {
    cwd: root, encoding: "utf8", timeout: 5_000
  });
}

test("0052 guard 放行52条无痕迹与53条完整状态，拒绝部分DDL和已落账结构缺失", () => {
  for (const [ledger, artifacts] of [["52", "0"], ["53", "5"]]) {
    const result = migrationGuard("open_academic_resource_provenance", ledger, artifacts);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "ACCEPTED");
  }
  for (let artifacts = 0; artifacts <= 5; artifacts++) {
    for (const ledger of [52, 53]) {
      if ((ledger === 52 && artifacts === 0) || (ledger === 53 && artifacts === 5)) continue;
      const result = migrationGuard("open_academic_resource_provenance", String(ledger), String(artifacts));
      assert.equal(result.status, 1, `${ledger}/${artifacts}: ${result.stderr}`);
      assert.equal(result.stdout, "ROLLBACK_BLOCKED", "既有半迁移必须阻断DDL前的镜像回滚");
    }
  }
});

test("0052 guard 对查询失败、空值和损坏探针输出阻断发布及旧镜像恢复", () => {
  for (const artifacts of ["", " ", "unavailable", "-1", "1.5", "0\n0", "0\t0"]) {
    const result = migrationGuard("open_academic_resource_provenance", "52", artifacts);
    assert.equal(result.status, 1, `Invalid probe output: ${JSON.stringify(artifacts)}`);
    assert.equal(result.stdout, "ROLLBACK_BLOCKED");
  }
  for (const artifacts of ["", "0", "5"]) {
    const result = migrationGuard("open_academic_resource_provenance", "52", artifacts, 1);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "ROLLBACK_BLOCKED");
  }
  const ledgerFailure = migrationGuard("open_academic_resource_provenance", "52", "0", 0, 1);
  assert.equal(ledgerFailure.status, 1);
  assert.equal(ledgerFailure.stdout, "ROLLBACK_BLOCKED");
});

test("0052 进入待迁移DDL窗口后账本未增长也不能恢复旧镜像，53条no-op可正常回滚", () => {
  assert.equal(decision("52", "52", 1, 1), false);
  assert.equal(decision("52", "53", 1, 1), false);
  assert.equal(decision("53", "53", 1, 0), true);
});

test("0053 历史结构门禁在当前发布的DDL前后及验收时继续核验", () => {
  assert.match(deployScript, /assert_migration_artifact_state "\$ledger_count" 54 "\$artifacts" 20 "0053 元数据导入质量批次"/);
  const calls = [...deployScript.matchAll(/^\s{0,2}abort_partial_metadata_import_batches_migration\s*$/gm)].map((match) => match.index!);
  assert.equal(calls.length, 4);
  const ddlWindow = deployScript.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
  assert.ok(calls[0]! < deployScript.indexOf("if MIGRATION_BACKUP_OUTPUT="));
  assert.ok(calls[1]! > deployScript.indexOf("compose --profile tools build migrate ops") && calls[1]! < ddlWindow);
  assert.ok(calls[2]! > ddlWindow && calls[2]! < deployScript.indexOf('die "数据库迁移命令失败。'));
  assert.ok(calls[3]! > deployScript.indexOf('die "数据库迁移命令失败。') && calls[3]! < deployScript.indexOf("\nTABLE_COUNT="));
  const probe = "metadata_import_batches_migration_artifact_count";
  assert.equal(deployFunction(probe, releaseVerifier), deployFunction(probe)
    .replace('mysql -uroot -p"$MYSQL_ROOT_PASSWORD"', 'mysql -usubject_agent -p"$MYSQL_PASSWORD"'), "发布前检查与发布验收必须使用同一结构契约");
  assert.match(releaseVerifier, /\[ "\$metadata_import_batches_shape" = "20" \]/);
});

test("0053 guard 仅放行53条无痕迹和54条完整结构，所有半DDL及已落账结构漂移均阻断回滚", () => {
  for (const [ledger, artifacts] of [["0", "0"], ["53", "0"], ["54", "20"], ["55", "20"]]) {
    const result = migrationGuard("metadata_import_batches", ledger!, artifacts!);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "ACCEPTED");
  }
  for (let artifacts = 0; artifacts <= 20; artifacts++) {
    for (const ledger of [53, 54]) {
      if ((ledger === 53 && artifacts === 0) || (ledger === 54 && artifacts === 20)) continue;
      const result = migrationGuard("metadata_import_batches", String(ledger), String(artifacts));
      assert.equal(result.status, 1, `${ledger}/${artifacts}: ${result.stderr}`);
      assert.equal(result.stdout, "ROLLBACK_BLOCKED");
    }
  }
});

test("0053 guard 对失败查询和损坏输出 fail-closed，DDL已开始时禁止镜像回滚", () => {
  for (const artifacts of ["", " ", "unavailable", "-1", "1.5", "0\n0", "0\t0", " 20", "020", "21"]) {
    const result = migrationGuard("metadata_import_batches", "53", artifacts);
    assert.equal(result.status, 1, `Invalid probe output: ${JSON.stringify(artifacts)}`);
    assert.equal(result.stdout, "ROLLBACK_BLOCKED");
  }
  for (const [probeStatus, ledgerStatus] of [[1, 0], [0, 1]]) {
    const result = migrationGuard("metadata_import_batches", "53", "0", probeStatus, ledgerStatus);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "ROLLBACK_BLOCKED");
  }
  assert.equal(decision("53", "53", 1, 1), false);
  assert.equal(decision("53", "54", 1, 1), false);
  assert.equal(decision("54", "54", 1, 0), true);
});

test("当前发布基线为62条迁移/106应用表/107总表，0054四个检查点保持精确结构探针", () => {
  assert.match(releaseVerifier, /\[ "\$expected_migrations" = "62" \]/);
  assert.match(releaseVerifier, /本发布契约应为 62/);
  assert.match(releaseVerifier, /\[ "\$application_table_count" = "106" \]/);
  assert.match(releaseVerifier, /\[ "\$total_table_count" = "107" \]/);
  assert.match(deployScript, /\[ "\$\{TABLE_COUNT:-0\}" = "107" \]/);
  assert.match(deployScript, /assert_migration_artifact_state "\$ledger_count" 55 "\$artifacts" 52 "0054 /);
  const calls = [...deployScript.matchAll(/^\s{0,2}abort_partial_graph_update_tasks_migration\s*$/gm)].map((match) => match.index!);
  assert.equal(calls.length, 4);
  const ddlWindow = deployScript.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
  assert.ok(calls[0]! < deployScript.indexOf("if MIGRATION_BACKUP_OUTPUT="));
  assert.ok(calls[1]! > deployScript.indexOf("compose --profile tools build migrate ops") && calls[1]! < ddlWindow);
  assert.ok(calls[2]! > ddlWindow && calls[2]! < deployScript.indexOf('die "数据库迁移命令失败。'));
  assert.ok(calls[3]! > deployScript.indexOf('die "数据库迁移命令失败。') && calls[3]! < deployScript.indexOf("\nTABLE_COUNT="));
  const probe = "graph_update_tasks_migration_artifact_count";
  assert.equal(deployFunction(probe, releaseVerifier), deployFunction(probe)
    .replace('mysql -uroot -p"$MYSQL_ROOT_PASSWORD"', 'mysql -usubject_agent -p"$MYSQL_PASSWORD"'));
  assert.match(releaseVerifier, /\[ "\$graph_update_tasks_shape" = "52" \]/);
});

test("0054 guard 拒绝全部部分DDL、账本结构漂移和损坏查询，并阻断unsafe rollback", () => {
  for (const [ledger, artifacts] of [["0", "0"], ["54", "0"], ["55", "52"], ["56", "52"]]) {
    const result = migrationGuard("graph_update_tasks", ledger!, artifacts!);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "ACCEPTED");
  }
  for (let artifacts = 0; artifacts <= 52; artifacts++) {
    for (const ledger of [54, 55]) {
      if ((ledger === 54 && artifacts === 0) || (ledger === 55 && artifacts === 52)) continue;
      const result = migrationGuard("graph_update_tasks", String(ledger), String(artifacts));
      assert.equal(result.status, 1, `${ledger}/${artifacts}: ${result.stderr}`);
      assert.equal(result.stdout, "ROLLBACK_BLOCKED");
    }
  }
  for (const artifacts of ["", " ", "unavailable", "-1", "1.5", "0\n0", "0\t0", " 52", "052", "53"]) {
    const result = migrationGuard("graph_update_tasks", "54", artifacts);
    assert.equal(result.status, 1, `Invalid probe output: ${JSON.stringify(artifacts)}`);
    assert.equal(result.stdout, "ROLLBACK_BLOCKED");
  }
  for (const [probeStatus, ledgerStatus] of [[1, 0], [0, 1]]) {
    const result = migrationGuard("graph_update_tasks", "54", "0", probeStatus, ledgerStatus);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "ROLLBACK_BLOCKED");
  }
  assert.equal(decision("54", "54", 1, 1), false, "第一条DDL落地但账本未增长不得回滚");
  assert.equal(decision("54", "55", 1, 1), false, "已完成迁移不得使用旧镜像");
  assert.equal(decision("55", "55", 1, 0), true, "可信no-op保留正常回滚");
});

for (const [migration, tag, target, expected] of [
  ["research_index_jobs", "0055", 56, 35],
  ["research_embedding_space", "0056", 57, 2]
] as const) {
  test(`${tag} 结构探针在备份前、DDL前、迁移失败和成功后核验，验收复用同一查询`, () => {
    const probe = `${migration}_migration_artifact_count`;
    assert.equal(deployFunction(probe, releaseVerifier), deployFunction(probe)
      .replace('mysql -uroot -p"$MYSQL_ROOT_PASSWORD"', 'mysql -usubject_agent -p"$MYSQL_PASSWORD"'));
    const guard = deployFunction(`abort_partial_${migration}_migration`);
    assert.ok(guard.includes(`assert_migration_artifact_state "$ledger_count" ${target} "$artifacts" ${expected} "${tag} `));
    assert.ok(releaseVerifier.includes(`[ "$${migration}_shape" = "${expected}" ] || fail`));
    const calls = [...deployScript.matchAll(new RegExp(`^\\s{0,2}abort_partial_${migration}_migration\\s*$`, "gm"))]
      .map((match) => match.index!);
    assert.equal(calls.length, 4);
    const ddlWindow = deployScript.indexOf("\nROLLBACK_MIGRATION_WINDOW_ENTERED=1\n");
    assert.ok(calls[0]! < deployScript.indexOf("if MIGRATION_BACKUP_OUTPUT="));
    assert.ok(calls[1]! > deployScript.indexOf("compose --profile tools build migrate ops") && calls[1]! < ddlWindow);
    assert.ok(calls[2]! > ddlWindow && calls[2]! < deployScript.indexOf('die "数据库迁移命令失败。'));
    assert.ok(calls[3]! > deployScript.indexOf('die "数据库迁移命令失败。') && calls[3]! < deployScript.indexOf("\nTABLE_COUNT="));
  });

  test(`${tag} guard 逐个拒绝部分DDL与账本结构漂移，完整但未落账同样禁止恢复旧镜像`, () => {
    for (const [ledger, artifacts] of [[0, 0], [target - 1, 0], [target, expected], [target + 1, expected]]) {
      const result = migrationGuard(migration, String(ledger), String(artifacts));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "ACCEPTED");
    }
    for (let artifacts = 0; artifacts <= expected; artifacts++) {
      for (const ledger of [target - 1, target, target + 1]) {
        if ((ledger < target && artifacts === 0) || (ledger >= target && artifacts === expected)) continue;
        const result = migrationGuard(migration, String(ledger), String(artifacts));
        assert.equal(result.status, 1, `${ledger}/${artifacts}: ${result.stderr}`);
        assert.equal(result.stdout, "ROLLBACK_BLOCKED", "半DDL必须设置持久结构变化标志，不能按旧镜像恢复");
      }
    }
    assert.equal(decision(String(target - 1), String(target - 1), 1, 1), false, "DDL开始后无账本增量也禁止回滚");
    assert.equal(decision(String(target - 1), String(target), 1, 1), false, "迁移完成禁止旧镜像读取新结构");
    assert.equal(decision(String(target), String(target), 1, 0), true, "结构完整的no-op允许原有回滚");
  });

  test(`${tag} 探针查询失败、账本读取失败与损坏输出必须fail-closed`, () => {
    for (const artifacts of ["", " ", "unavailable", "-1", "1.5", "0\n0", "0\t0", " 0", "00", String(expected + 1)]) {
      for (const ledger of [target - 1, target]) {
        const result = migrationGuard(migration, String(ledger), artifacts);
        assert.equal(result.status, 1, `Invalid probe output: ${JSON.stringify(artifacts)}`);
        assert.equal(result.stdout, "ROLLBACK_BLOCKED");
      }
    }
    for (const artifacts of ["", "0", String(expected)]) {
      for (const [probeStatus, ledgerStatus] of [[1, 0], [0, 1]]) {
        const result = migrationGuard(migration, String(target), artifacts, probeStatus, ledgerStatus);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "ROLLBACK_BLOCKED");
      }
    }
  });
}

test("0055探针覆盖SQL全部25列形状、双复合外键以及三个唯一和两个队列索引", () => {
  const probe = deployFunction("research_index_jobs_migration_artifact_count");
  const migration = readFileSync(path.join(root, "backend/drizzle/0055_research_index_jobs.sql"), "utf8");
  const columnNames = [...migration.matchAll(/^\s*`([^`]+)`\s/gm)].map((match) => match[1]!);
  assert.equal(columnNames.length, 25);
  const definitions = probe.match(/    select 'id' col,[\s\S]*?\n  \) e on e.col=c.column_name/)![0];
  assert.equal((definitions.match(/\bselect\b/g) ?? []).length, 25);
  assert.deepEqual([...definitions.matchAll(/select '([^']+)'/g)].map((match) => match[1]), columnNames);
  for (const token of ["t.table_type='BASE TABLE'", "t.engine='InnoDB'", "c.table_name=t.table_name)=25",
    "binary c.column_type=binary e.typ", "c.is_nullable=e.nullable", "<=> binary e.def", "c.ordinal_position=e.pos",
    "case when c.column_name='updated_at' and lower(c.extra)='default_generated on update current_timestamp'",
    "then 'default_generated on update current_timestamp()' else lower(c.extra) end)=e.ext",
    "'active_key','varchar(100)','YES',null", "enum('queued','running','completed','failed','cancelled')",
    "default_generated on update current_timestamp()", "r.delete_rule='RESTRICT'", "r.update_rule='NO ACTION'",
    "r.unique_constraint_schema=database()", "min(k.referenced_table_schema)=database()", "having count(*)=2",
    "group_concat(k.referenced_column_name order by k.ordinal_position)='project_id,id'",
    "group_concat(k.position_in_unique_constraint order by k.ordinal_position)='1,2'",
    "group_concat(k.column_name order by k.ordinal_position)='project_id,ingestion_job_id'",
    "group_concat(k.column_name order by k.ordinal_position)='project_id,corpus_id'",
    "research_index_jobs_ingestion_fk", "research_index_jobs_corpus_fk",
    "research_ingestion_jobs_project_id_uidx", "research_corpora_project_id_uidx",
    "count(sub_part)=0", "count(expression)=0", "min(is_visible)='YES'", "min(index_type)='BTREE'",
    "index_name='PRIMARY'", "index_name='research_index_jobs_public_uidx'", "index_name='research_index_jobs_active_uidx'",
    "index_name='research_index_jobs_request_uidx' and max(non_unique)=0 and count(*)=3 and group_concat(column_name order by seq_in_index)='ingestion_job_id,created_by,request_key'",
    "index_name='research_index_jobs_claim_idx' and min(non_unique)=1 and count(*)=3 and group_concat(column_name order by seq_in_index)='status,lease_expires_at,id'",
    "index_name='research_index_jobs_corpus_idx' and min(non_unique)=1 and count(*)=3 and group_concat(column_name order by seq_in_index)='project_id,corpus_id,id'"
  ]) assert.ok(probe.includes(token), token);
  assert.match(probe, /\(select count\(\*\) from information_schema.tables where table_schema=database\(\) and table_name='research_index_jobs'\)/,
    "已存在但定义错误的表必须仍有迁移痕迹");
});

test("0056探针同时计入列存在和准确可空形状，不将错误定义误判为尚未迁移", () => {
  const probe = deployFunction("research_embedding_space_migration_artifact_count");
  assert.equal((probe.match(/select count\(\*\) from information_schema.columns/g) ?? []).length, 2);
  assert.match(probe, /column_name='space_hash'\)\s+\+ \(select count/);
  for (const token of ["table_schema=database()", "table_name='research_chunk_embeddings'", "column_name='space_hash'",
    "binary column_type=binary 'varchar(64)'", "is_nullable='YES'", "column_default is null", "extra=''", "generation_expression=''"
  ]) assert.ok(probe.includes(token), token);
  assert.doesNotMatch(probe, /\b(update|insert|alter|delete|drop)\b/i, "探针只读取结构，不为旧向量补造space_hash");
});

test("0055与0056发布探针正确传递只读SQL，两个部署入口通过语法检查而不执行", () => {
  for (const script of [deployScript, releaseVerifier]) {
    for (const [name, expected] of [["research_index_jobs", "35"], ["research_embedding_space", "2"]]) {
      const probe = deployFunction(`${name}_migration_artifact_count`, script);
      const result = spawnSync("bash", ["-c", `set -euo pipefail
exec 3>&1
test_expected="$1"
docker() { exit 99; }
compose() {
  [ "$1" = exec ] && [ "$2" = -T ] && [ "$3" = mysql ] || exit 98
  printf '%s' "\${@: -1}" >&3
  printf '%s' "$test_expected"
}
${probe}
${name}_migration_artifact_count
`, "probe-test", expected!], { encoding: "utf8", timeout: 5_000 });
      assert.equal(result.status, 0, result.stderr);
      const query = probe.match(/<<'SQL'\n([\s\S]*?)\nSQL/)?.[1];
      assert.ok(query);
      assert.equal(result.stdout, query + expected);
    }
  }
  for (const filename of ["deploy/一键部署.sh", "deploy/verify-release.sh"]) {
    const result = spawnSync("bash", ["-n", path.join(root, filename)], { encoding: "utf8", timeout: 5_000 });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("graph-update-worker 采用数据库专用网络/非root/资源上限并接入发布、停写与回滚", () => {
  const compose = readFileSync(path.join(root, "deploy/docker-compose.production.yml"), "utf8");
  const worker = compose.match(/^  graph-update-worker:\n[\s\S]*?(?=^  [a-z][\w-]*:)/m)?.[0];
  assert.ok(worker);
  for (const pattern of [/image: \$\{BACKEND_IMAGE:/, /user: node/, /read_only: true/,
    /cap_drop: \["ALL"\]/, /no-new-privileges:true/, /pids_limit: 64/,
    /mem_limit: \$\{GRAPH_UPDATE_WORKER_MEMORY_LIMIT:-384m\}/, /cpus: \$\{GRAPH_UPDATE_WORKER_CPU_LIMIT:-0.5\}/,
    /\/tmp:rw,noexec,nosuid,nodev,size=8m/, /"node", "backend\/dist\/graph-update-worker\.js"/, /max-size: "10m"/, /max-file: "3"/]) {
    assert.match(worker, pattern);
  }
  assert.doesNotMatch(worker, /env_file:|volumes:|ports:|API_KEY|SECRET|TOKEN|\bprivate\b/);
  assert.match(worker, /networks:\n      - graph-updates/);
  assert.match(compose, /  graph-updates:\n    internal: true/);
  const environment = worker.match(/    environment:\n([\s\S]*?)    depends_on:/)?.[1];
  assert.ok(environment);
  assert.deepEqual([...environment.matchAll(/^      ([A-Z_]+):/gm)].map((match) => match[1]),
    ["NODE_ENV", "DATABASE_URL", "GRAPH_UPDATE_POLL_MS", "GRAPH_UPDATE_HEARTBEAT_FILE"]);
  assert.match(deployScript, /writer_quiesce_services\+=\(graph-update-worker\)/);
  assert.match(deployScript, /application_internal_services=\(image-sanitizer backend[^\n]*graph-update-worker/);
  assert.match(deployScript, /compose up --no-start --no-build --no-deps --force-recreate "\$\{application_internal_services\[@\]\}"/);
  assert.match(deployFunction("stop_application_services_fail_closed"), /application_services=\([^\n]*graph-update-worker/);
  assert.match(deployFunction("stop_application_services_fail_closed"), /for service in "\$\{application_services\[@\]\}"; do/);
  assert.match(deployFunction("restore_rollback_images"), /test -f \/app\/backend\/dist\/graph-update-worker.js[^\n]*\n\s+rollback_services\+=\(graph-update-worker\)/);
  assert.match(deployFunction("restore_rollback_images"), /if ! compose stop graph-update-worker[^\n]*rollback_startup_failed; return 1/);
  const services = releaseVerifier.match(/for service in ([^;]+); do/)![1]!.split(" ");
  assert.equal(services.length, 14);
  assert.ok(services.includes("graph-update-worker"));
  assert.match(readFileSync(path.join(root, "deploy/backend.Dockerfile"), "utf8"), /test -s backend\/dist\/graph-update-worker.js/);

  const health = JSON.parse(worker.match(/      test: (\[.*\])/)![1]!) as string[];
  const now = Date.now();
  for (const [status, updatedAt, pollMs, healthy] of [
    ["idle", new Date(now).toISOString(), "1000", true], ["working", new Date(now).toISOString(), "1000", true],
    ["error", new Date(now).toISOString(), "1000", false], ["starting", new Date(now).toISOString(), "1000", false],
    ["idle", "invalid", "1000", false], ["idle", new Date(now - 31_000).toISOString(), "1000", false],
    ["idle", new Date(now + 60_000).toISOString(), "1000", false],
    ["idle", new Date(now - 60_000).toISOString(), "60000", true],
    ["idle", new Date(now - 76_000).toISOString(), "60000", false],
    ["idle", new Date(now - 31_000).toISOString(), "invalid", false],
    ["idle", new Date(now - 76_000).toISOString(), "99999999", false]
  ] as const) {
    let exitCode = 0;
    runInNewContext(health[3]!, { require: () => ({ readFileSync: () => JSON.stringify({ status, updatedAt }) }),
      process: { env: { GRAPH_UPDATE_POLL_MS: pollMs }, exit: (code: number) => { exitCode = code; } }, Date });
    assert.equal(exitCode === 0, healthy, `${status}/${updatedAt}`);
  }
});

test("生产验收分别核对 backend/eval-worker 三元身份与实际镜像", () => {
  assert.match(releaseVerifier, /expected_source_commit="\$\{DEPLOY_SOURCE_COMMIT:-\}"/);
  assert.match(releaseVerifier, /expected_runtime_source_commit="\$\{RESEARCH_EVAL_SOURCE_COMMIT:-\$expected_source_commit\}"/);
  assert.match(releaseVerifier, /expected_runtime_migration_head="\$\{RESEARCH_EVAL_MIGRATION_HEAD:-\$expected_migration_head\}"/);
  assert.match(releaseVerifier, /expected_runtime_image_id="\$\{RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST:-\$backend_actual_image_id\}"/);
  assert.match(releaseVerifier, /backend_source_commit="\$\(container_env_value "\$backend_container_id" RESEARCH_EVAL_SOURCE_COMMIT\)"/);
  assert.match(releaseVerifier, /eval_worker_source_commit="\$\(container_env_value "\$eval_worker_container_id" RESEARCH_EVAL_SOURCE_COMMIT\)"/);
  assert.match(releaseVerifier, /backend_actual_image_id="\$\(docker inspect --format '\{\{\.Image\}\}' "\$backend_container_id"/);
  assert.match(releaseVerifier, /eval_worker_actual_image_id="\$\(docker inspect --format '\{\{\.Image\}\}' "\$eval_worker_container_id"/);
  assert.match(releaseVerifier, /release_runtime_identity_is_bound/);
  assert.match(releaseVerifier, /"\$eval_worker_declared_image_id" "\$eval_worker_actual_image_id"/);
  assert.doesNotMatch(releaseVerifier, /compose exec -T backend node -e '[\s\S]*RESEARCH_EVAL_SOURCE_COMMIT/, "不得只验证 backend 内变量非空");
});

test("手选模型通道不会误触发自动路由，发布验证逐通道核对固定 ID", () => {
  assert.match(deployScript, /\^\(LLM_API_KEY\|SILICONFLOW_API_KEY\|DEEPSEEK_API_KEY\)=\.\+/);
  assert.match(deployScript, /\^\(CLAUDE_API_KEY\|OPENAI_API_KEY\|CUSTOM_LLM_API_KEY\)=\.\+/);
  assert.match(deployScript, /保留既有默认模型不变/);
  for (const [envName, modelId] of [
    ["LLM_API_KEY", "glm-4-flash"],
    ["SILICONFLOW_API_KEY", "qwen-7b"],
    ["DEEPSEEK_API_KEY", "deepseek-v4-flash"],
    ["CLAUDE_API_KEY", "claude-configured"],
    ["OPENAI_API_KEY", "openai-configured"],
    ["CUSTOM_LLM_API_KEY", "customer-openai"]
  ]) {
    assert.match(releaseVerifier, new RegExp(`assert_configured_model_visible "${envName}" "${modelId}"`));
  }
  assert.match(releaseVerifier, /VERIFY_MANUAL_MODEL_CONNECTIVITY/);
  assert.match(releaseVerifier, /node backend\/dist\/configured-model-probe\.js/);
  assert.match(releaseVerifier, /可选探针未通过；已记录为上游通道告警，不阻断网站发布/);
  assert.doesNotMatch(releaseVerifier, /fail "已配置的 Claude\/GPT\/学校手选模型未通过真实流式探针"/);
});

test("生产配置每次部署收紧权限，成功后保存当前检索回滚基线", () => {
  assert.match(deployScript, /chmod 600 "\$ENV_FILE" \|\| die/);
  assert.match(deployScript, /elif \[ "\$code" -eq 0 \] && \[ -f deploy\/searxng\/settings\.yml \]; then/);
});
