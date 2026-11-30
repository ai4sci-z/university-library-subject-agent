import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const deploy = path.join(root, "deploy");
const loopSource = readFileSync(path.join(deploy, "backup-loop.sh"), "utf8");
const statusScript = path.join(deploy, "backup-status.sh");
const compose = readFileSync(path.join(deploy, "docker-compose.production.yml"), "utf8");
const example = parseEnv(readFileSync(path.join(deploy, ".env.production.example"), "utf8"));
const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const fields = (value: string) => Object.fromEntries(value.trim().split("\n").map((line) => line.split("=")));

async function eventually<T>(read: () => Promise<T>, accepted: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (accepted(value)) return value;
    } catch { /* Atomic status files may not exist yet. */ }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for backup test state");
}

async function fixture(t: TestContext, backup = "exit 0\n") {
  const directory = await mkdtemp(path.join(tmpdir(), "backup-schedule-"));
  await chmod(directory, 0o700);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const backups = path.join(directory, "backups");
  await mkdir(bin, { mode: 0o700 });
  await mkdir(backups, { mode: 0o700 });
  const script = path.join(directory, "backup-loop.sh");
  await writeFile(script, loopSource, { mode: 0o600 });
  await writeFile(path.join(directory, "backup.sh"), `#!/bin/sh\numask 077\n${backup}`, { mode: 0o600 });
  const clock = path.join(directory, "clock");
  const sleepLog = path.join(directory, "sleep.log");
  await writeFile(clock, "1800000000\n", { mode: 0o600 });
  await writeFile(path.join(bin, "date"), '#!/bin/sh\ncat "$TEST_CLOCK"\n', { mode: 0o700 });
  await writeFile(path.join(bin, "sleep"), `#!/bin/sh
umask 077
printf '%s\\n' "$1" >> "$TEST_SLEEP_LOG"
if [ "\${TEST_ADVANCE_ONCE:-0}" = 1 ] && [ ! -e "$TEST_DIR/advanced" ]; then
  : > "$TEST_DIR/advanced"
  now=$(cat "$TEST_CLOCK")
  printf '%s\\n' "$((now + $1))" > "$TEST_CLOCK"
  exit 0
fi
exec /bin/sleep 300
`, { mode: 0o700 });
  const env = {
    ...baseEnv, PATH: `${bin}:${baseEnv.PATH}`, BACKUP_DIR: backups,
    BACKUP_INTERVAL_SECONDS: "60", TEST_DIR: directory, TEST_CLOCK: clock, TEST_SLEEP_LOG: sleepLog
  };
  return { directory, backups, script, env, clock, sleepLog };
}

function launch(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, string> = {}) {
  const child = spawn("sh", [f.script], { env: { ...f.env, ...overrides }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Scheduler did not stop its child")); }, 5_000);
    });
    try { return await Promise.race([closed, timeout]); } finally { clearTimeout(timer); }
  };
  t.after(stop);
  return { child, stop, output: () => `${stdout}\n${stderr}` };
}

async function state(f: Awaited<ReturnType<typeof fixture>>) {
  return fields(await readFile(path.join(f.backups, "scheduler.result"), "utf8"));
}

test("invalid intervals and retention fail before any backup or directory write", async (t) => {
  const f = await fixture(t, ': > "$TEST_DIR/invoked"\n');
  for (const interval of ["0", "59", "604801", "-60", "060", "60.5", "NaN", "999999999999999999", "60\n99"]) {
    const result = spawnSync("sh", [f.script], {
      env: { ...f.env, BACKUP_DIR: path.join(f.directory, "must-not-exist"), BACKUP_INTERVAL_SECONDS: interval },
      encoding: "utf8", timeout: 2_000
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /invalid BACKUP_INTERVAL_SECONDS/);
  }
  for (const keep of ["0", "-1", "1.5", "3651", "bad"]) {
    assert.equal(spawnSync("sh", [f.script], {
      env: { ...f.env, BACKUP_KEEP_DAYS: keep }, timeout: 2_000
    }).status, 2);
  }
  assert.equal((await readdir(f.directory)).includes("invoked"), false);
  assert.equal((await readdir(f.directory)).includes("must-not-exist"), false);
  assert.deepEqual(await readdir(f.backups), []);
});

test("failure retries at the next interval, preserves failure after success, and emits no child output", async (t) => {
  const f = await fixture(t, `count=0
[ ! -f "$TEST_DIR/count" ] || count=$(cat "$TEST_DIR/count")
count=$((count + 1))
printf '%s\\n' "$count" > "$TEST_DIR/count"
printf '%s\\n' 'fixture-private-client-error' >&2
[ "$count" -ne 1 ] || exit 7
exit 0
`);
  const running = launch(t, f, { TEST_ADVANCE_ONCE: "1" });
  const saved = await eventually(() => state(f), (value) => value.state === "waiting" && value.last_success_epoch === "1800000060");
  assert.equal(saved.last_failure_epoch, "1800000000");
  assert.equal(saved.last_failure_exit_code, "7");
  assert.equal(saved.next_due_epoch, "1800000120");
  await eventually(() => readFile(f.sleepLog, "utf8"), (value) => value === "60\n60\n");
  assert.equal(await readFile(path.join(f.directory, "count"), "utf8"), "2\n");
  assert.equal((await stat(f.backups)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(f.backups, "scheduler.result"))).mode & 0o777, 0o600);
  assert.equal(await running.stop(), 0);
  assert.doesNotMatch(running.output(), /fixture-private-client-error/);
  assert.equal((await state(f)).state, "stopped");
  assert.deepEqual(await readdir(f.backups), ["scheduler.result"]);
});

test("restart retains next due and does not rerun immediately; changed intervals reschedule from completion", async (t) => {
  const f = await fixture(t, 'printf "run\\n" >> "$TEST_DIR/runs"\n');
  const first = launch(t, f);
  await eventually(() => state(f), (value) => value.last_success_epoch === "1800000000");
  await first.stop();
  const second = launch(t, f, { BACKUP_INTERVAL_SECONDS: "120" });
  const saved = await eventually(() => state(f), (value) => value.state === "waiting" && value.interval_seconds === "120");
  assert.equal(saved.next_due_epoch, "1800000120");
  await eventually(() => readFile(f.sleepLog, "utf8"), (value) => value.includes("120\n"));
  assert.equal(await readFile(path.join(f.directory, "runs"), "utf8"), "run\n");
  await second.stop();
});

test("default and maximum intervals are accepted, and a failed sleep exits without spinning", async (t) => {
  for (const [configured, expected] of [["", "86400"], ["604800", "604800"]]) {
    const f = await fixture(t);
    const running = launch(t, f, { BACKUP_INTERVAL_SECONDS: configured! });
    const saved = await eventually(() => state(f), (value) => value.state === "waiting" && value.last_success_epoch !== "0");
    assert.equal(saved.interval_seconds, expected);
    assert.equal(saved.next_due_epoch, String(1800000000 + Number(expected)));
    await running.stop();
  }
  const f = await fixture(t, 'printf "run\\n" >> "$TEST_DIR/runs"\n');
  await writeFile(path.join(f.directory, "bin/sleep"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const result = spawnSync("sh", [f.script], { env: f.env, encoding: "utf8", timeout: 3_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /interval wait failed/);
  assert.equal(await readFile(path.join(f.directory, "runs"), "utf8"), "run\n");
});

test("TERM cancels an active backup, reaps its child, and persists interrupted-run metadata", async (t) => {
  const f = await fixture(t, `/bin/sleep 300 &
child=$!
trap 'kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; : > "$TEST_DIR/cleaned"; exit 143' TERM INT HUP
printf '%s\\n' "$child" > "$TEST_DIR/child.pid"
wait "$child"
`);
  const running = launch(t, f);
  const pid = Number(await eventually(() => readFile(path.join(f.directory, "child.pid"), "utf8"), (value) => /^\d+\n$/.test(value)));
  assert.equal(await running.stop(), 0);
  assert.equal((await readdir(f.directory)).includes("cleaned"), true);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const saved = await state(f);
  assert.equal(saved.state, "stopped");
  assert.equal(saved.last_failure_exit_code, "143");
  assert.equal(saved.next_due_epoch, "1800000060");
});

test("crashed running state delays retry and data in status files is never executed", async (t) => {
  const f = await fixture(t, ': > "$TEST_DIR/invoked"\n');
  await writeFile(path.join(f.backups, "scheduler.result"), `format=subject-agent-backup-scheduler.v1
state=running
interval_seconds=60
keep_days=14
started_at_epoch=1799999990
finished_at_epoch=0
next_due_epoch=0
last_success_epoch=1799999980
last_failure_epoch=0
last_failure_exit_code=0
exit_code=0
untrusted=$(touch "$TEST_DIR/unsafe")
`, { mode: 0o600 });
  const running = launch(t, f);
  const saved = await eventually(() => state(f), (value) => value.state === "waiting");
  assert.equal(saved.last_failure_exit_code, "125");
  assert.equal(saved.last_success_epoch, "1799999980");
  assert.equal(saved.next_due_epoch, "1800000060");
  assert.equal((await readdir(f.directory)).includes("unsafe"), false);
  assert.equal((await readdir(f.directory)).includes("invoked"), false);
  await running.stop();
});

async function resultFixture(f: Awaited<ReturnType<typeof fixture>>, batch: string, epoch: number, success: boolean) {
  const artifactNames = ["database.sql.gz", "objects.tar.gz", "config.tar.gz", "references.tsv"];
  const digest = "a".repeat(64);
  if (success) {
    for (const name of artifactNames) await writeFile(path.join(f.backups, `${batch}-${name}`), "fixture\n", { mode: 0o600 });
    const kinds = ["database", "objects", "config", "references"];
    await writeFile(path.join(f.backups, `subject-agent-backup-${batch}.manifest`), [
      "format=subject-agent-backup.v2", `batch_id=${batch}`, "created_at=2027-01-15T08:00:00Z",
      ...kinds.flatMap((kind, index) => [`${kind}_file=${batch}-${artifactNames[index]}`, `${kind}_sha256=${digest}`]),
      "reference_count=3", "migration_count=56", `migration_head=${digest}`, "complete=true", ""
    ].join("\n"), { mode: 0o600 });
  }
  await writeFile(path.join(f.backups, `subject-agent-backup-${batch}.result`), [
    "format=subject-agent-backup-result.v1", `status=${success ? "success" : "failure"}`, `batch_id=${batch}`,
    "started_at=2027-01-15T08:00:00Z", "completed_at=2027-01-15T08:00:00Z",
    `reason_code=${success ? "OK" : "DUMP_FAILED"}`, `manifest_file=${success ? `subject-agent-backup-${batch}.manifest` : "none"}`,
    `finished_at_epoch=${epoch}`, `exit_code=${success ? 0 : 7}`, "private_field=fixture-hidden-value", ""
  ].join("\n"), { mode: 0o600 });
}

test("read-only status detects missing/stale/failed success and validates manifest metadata without printing private fields", async (t) => {
  const f = await fixture(t);
  const run = (check = true) => spawnSync("sh", [statusScript, ...(check ? ["--check"] : [])], {
    env: f.env, encoding: "utf8", timeout: 3_000
  });
  assert.equal(run().status, 1);
  assert.equal(fields(run().stdout).health, "missing");
  assert.deepEqual(await readdir(f.backups), []);
  await resultFixture(f, "good", 1799999990, true);
  assert.equal(run().status, 0);
  assert.equal(fields(run().stdout).reference_count, "3");
  assert.equal(fields(run().stdout).migration_count, "56");
  assert.doesNotMatch(run().stdout, /fixture-hidden-value|private_field/);
  await resultFixture(f, "failed", 1799999995, false);
  assert.equal(run().status, 1);
  assert.equal(fields(run().stdout).health, "failed");
  assert.equal(fields(run().stdout).last_failure_exit_code, "7");
  assert.equal(run(false).status, 0);
  await writeFile(f.clock, "1800000120\n");
  assert.equal(fields(run().stdout).health, "stale");
  assert.equal(run().status, 1);
  await resultFixture(f, "fresh", 1800000119, true);
  assert.equal(run().status, 0);
  const filenames = await readdir(f.backups);
  const before = await Promise.all(filenames.map((name) => readFile(path.join(f.backups, name), "utf8")));
  run();
  assert.deepEqual(await readdir(f.backups), filenames);
  assert.deepEqual(await Promise.all(filenames.map((name) => readFile(path.join(f.backups, name), "utf8"))), before);
  await rm(path.join(f.backups, "fresh-config.tar.gz"));
  assert.equal(run().status, 1);
  assert.equal(fields(run().stdout).invalid_result_count, "1");
});

test("unsafe manifest fields, duplicate results, and future timestamps cannot claim a healthy backup", async (t) => {
  const f = await fixture(t);
  const run = () => spawnSync("sh", [statusScript, "--check"], { env: f.env, encoding: "utf8", timeout: 3_000 });
  await resultFixture(f, "unsafe", 1799999990, true);
  const manifest = path.join(f.backups, "subject-agent-backup-unsafe.manifest");
  const valid = await readFile(manifest, "utf8");
  for (const bad of [valid.replace("unsafe-config.tar.gz", "../private.env"), valid.replace("complete=true", "complete=false"),
    valid.replace("migration_count=56", "migration_count=bad"), `${valid}unexpected=private-value\n`]) {
    await writeFile(manifest, bad);
    assert.equal(run().status, 1);
    assert.doesNotMatch(run().stdout, /private\.env/);
  }
  await writeFile(manifest, valid);
  const result = path.join(f.backups, "subject-agent-backup-unsafe.result");
  const validResult = await readFile(result, "utf8");
  await writeFile(result, `${validResult}status=success\n`);
  assert.equal(run().status, 1);
  await writeFile(result, validResult.replace("1799999990", "1800000001"));
  assert.equal(run().status, 1);
});

test("actual backup rejection emits the exact result contract consumed by status, with no database command", async (t) => {
  const f = await fixture(t);
  const forbidden = path.join(f.directory, "database-invoked");
  for (const name of ["mysql", "mysqldump"]) {
    await writeFile(path.join(f.directory, "bin", name), '#!/bin/sh\n: > "$TEST_DIR/database-invoked"\nexit 99\n', { mode: 0o700 });
  }
  // Invalid retention fails in backup.sh before client setup. Even a regression
  // cannot reach MySQL: both client commands are inert test executables.
  const result = spawnSync("sh", [path.join(deploy, "backup.sh")], {
    env: { ...f.env, BACKUP_KEEP_DAYS: "0" }, encoding: "utf8", timeout: 3_000
  });
  assert.equal(result.status, 1);
  const names = await readdir(f.backups);
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^subject-agent-backup-[A-Za-z0-9._-]+\.result$/);
  const contract = fields(await readFile(path.join(f.backups, names[0]!), "utf8"));
  assert.equal(contract.format, "subject-agent-backup-result.v1");
  assert.equal(contract.status, "failure");
  assert.equal(contract.manifest_file, "none");
  assert.equal(contract.reason_code, "SETTINGS_INVALID");
  assert.equal(contract.exit_code, "1");
  assert.equal(contract.finished_at_epoch, "1800000000");
  const status = spawnSync("sh", [statusScript, "--check"], { env: f.env, encoding: "utf8", timeout: 3_000 });
  assert.equal(status.status, 1);
  assert.equal(fields(status.stdout).last_failure_batch_id, contract.batch_id);
  assert.equal(fields(status.stdout).last_failure_exit_code, "1");
  assert.equal(fields(status.stdout).invalid_result_count, "0");
  await assert.rejects(stat(forbidden), { code: "ENOENT" });
});

const composeEnv = {
  ...baseEnv, COMPOSE_DISABLE_ENV_FILE: "1", PUBLIC_ORIGIN: "https://backup-config.example.invalid",
  ...Object.fromEntries(["MYSQL_ROOT_PASSWORD", "MYSQL_APP_PASSWORD", "JWT_SECRET", "SEARXNG_SECRET",
    "DEEPSEEK_USER_SCOPE_SECRET", "RESEARCH_IMAGE_SANITIZER_SHARED_SECRET"].map((name) => [name, `fixture-only-${name.toLowerCase()}`]))
};
const composeAvailable = spawnSync("docker", ["compose", "version", "--short"], {
  env: composeEnv, encoding: "utf8", timeout: 10_000
}).status === 0;

type Mount = { type: string; source: string; target: string; read_only?: boolean; bind?: { create_host_path: boolean } };
interface BackupService {
  environment: Record<string, string>; user: string; read_only: boolean; cap_drop: string[]; cap_add: string[];
  security_opt: string[]; tmpfs: string[]; pids_limit: number; mem_limit: number | string; cpus: number | string;
  ports?: unknown[]; privileged?: boolean; volumes: Mount[]; entrypoint: string[];
  healthcheck: { test: string[] }; logging: { options: Record<string, string> };
}
function renderCompose(overrides: Record<string, string> = {}) {
  const result = spawnSync("docker", ["compose", "--project-name", "backup-config-test", "--project-directory", deploy,
    "--env-file", "/dev/null", "--file", "-", "--profile", "backup", "config", "--format", "json"], {
    env: { ...composeEnv, ...overrides }, input: compose, encoding: "utf8", timeout: 10_000
  });
  assert.equal(result.status, 0, result.error?.message ?? "offline Compose configuration failed");
  return JSON.parse(result.stdout).services.backup as BackupService;
}

test("offline Compose keeps sources read-only, actual canonical config mounts, limits, and all backup controls", {
  skip: composeAvailable ? false : "Docker Compose CLI unavailable for offline validation"
}, () => {
  const backup = renderCompose();
  assert.equal(backup.user, "0:0");
  assert.equal(backup.read_only, true);
  assert.deepEqual(backup.cap_drop, ["ALL"]);
  assert.deepEqual(backup.cap_add, ["DAC_READ_SEARCH"]);
  assert.deepEqual(backup.security_opt, ["no-new-privileges:true"]);
  assert.equal(backup.privileged, undefined);
  assert.equal(backup.ports, undefined);
  assert.equal(backup.pids_limit, 64);
  assert.equal(Number(backup.mem_limit), 512 * 1024 * 1024);
  assert.equal(Number(backup.cpus), 0.5);
  assert.match(backup.tmpfs.join(" "), /noexec.*nosuid.*nodev.*size=64m/);
  assert.equal(backup.logging.options["max-size"], "10m");
  assert.equal(backup.logging.options["max-file"], "3");
  assert.deepEqual(backup.entrypoint, ["sh", "/usr/local/bin/backup-loop.sh"]);
  assert.deepEqual(backup.healthcheck.test, ["CMD", "sh", "/usr/local/bin/backup-status.sh", "--check"]);
  assert.equal(backup.environment.BACKUP_INTERVAL_SECONDS, "86400");
  assert.equal(backup.environment.BACKUP_KEEP_DAYS, "14");
  assert.equal(backup.environment.BACKUP_LOCK_TIMEOUT_SECONDS, "30");
  assert.equal(backup.environment.BACKUP_MAX_DURATION_SECONDS, "900");
  assert.equal(example.BACKUP_INTERVAL_SECONDS, "86400");
  assert.equal(example.BACKUP_KEEP_DAYS, "14");
  assert.deepEqual(backup.volumes.filter((mount) => !mount.read_only).map((mount) => mount.target), ["/backups"]);
  assert.equal(backup.volumes.some((mount) => /docker.sock/.test(mount.source)), false);
  for (const name of ["backup.sh", "backup-loop.sh", "backup-status.sh", "restore.sh", "lib"]) {
    assert.ok(backup.volumes.some((mount) => mount.target === `/usr/local/bin/${name}` && mount.read_only));
  }
  const overrides = renderCompose({
    BACKUP_ENV_FILE: "/isolated/custom env/active.env", BACKUP_COMPOSE_FILE: "/isolated/custom compose/active.yml",
    BACKUP_CONFIG_HOST_DIR: "/isolated/config", BACKUP_INTERVAL_SECONDS: "120", BACKUP_KEEP_DAYS: "7",
    MYSQL_HOST: "isolated-db", MYSQL_PORT: "13306", MYSQL_USER: "backup-reader", MYSQL_DATABASE: "isolated_fixture"
  });
  assert.equal(overrides.volumes.some((mount) => mount.target === "/backup-config"), false);
  for (const [target, source] of [["/backup-config/nginx.conf", "/isolated/config/nginx.conf"],
    ["/backup-config/searxng", "/isolated/config/searxng"], ["/backup-config/mysql-init", "/isolated/config/mysql-init"],
    ["/backup-config/.env.production", "/isolated/custom env/active.env"],
    ["/backup-config/docker-compose.production.yml", "/isolated/custom compose/active.yml"]]) {
    const mount = overrides.volumes.find((item) => item.target === target)!;
    assert.equal(mount.source, source);
    assert.equal(mount.read_only, true);
    assert.notEqual(mount.bind?.create_host_path, true);
  }
  assert.equal(overrides.environment.MYSQL_HOST, "isolated-db");
  assert.equal(overrides.environment.MYSQL_PORT, "13306");
  assert.equal(overrides.environment.MYSQL_DATABASE, "isolated_fixture");
  assert.equal(overrides.environment.BACKUP_INTERVAL_SECONDS, "120");
  assert.equal(overrides.environment.BACKUP_KEEP_DAYS, "7");
  assert.equal(Object.keys(backup.environment).some((key) => /^(LLM_|JWT_|DEEPSEEK_|SILICONFLOW_)/.test(key)), false);
});

test("one-click passes actual custom env and Compose paths to canonical mounts without executing deployment", async (t) => {
  const f = await fixture(t);
  const source = readFileSync(path.join(deploy, "一键部署.sh"), "utf8");
  const helper = source.match(/^compose\(\) \{\n[\s\S]*?^\}/m)?.[0];
  assert.ok(helper);
  await mkdir(path.join(f.directory, "custom paths"), { mode: 0o700 });
  await writeFile(path.join(f.directory, "bin/docker"), `#!/bin/sh
printf '%s\\n' "$BACKUP_ENV_FILE" "$BACKUP_COMPOSE_FILE"
printf '%s\\n' "$@"
`, { mode: 0o700 });
  const result = spawnSync("bash", ["-c", `${helper}\ncompose config --quiet`], {
    cwd: f.directory, env: { ...f.env, ENV_FILE: "custom paths/actual.env", COMPOSE_FILE: "custom paths/actual.yml",
      BACKUP_ENV_FILE: "/wrong/env", BACKUP_COMPOSE_FILE: "/wrong/compose" }, encoding: "utf8", timeout: 3_000
  });
  assert.equal(result.status, 0, result.stderr);
  const physical = await realpath(f.directory);
  assert.deepEqual(result.stdout.trim().split("\n"), [path.join(physical, "custom paths/actual.env"),
    path.join(physical, "custom paths/actual.yml"), "compose", "-f", "custom paths/actual.yml", "--env-file", "custom paths/actual.env", "config", "--quiet"]);
});
