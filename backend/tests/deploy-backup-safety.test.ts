import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const script = path.join(root, "deploy/backup.sh");
const helper = path.join(root, "deploy/lib/backup-objects.sh");
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const hex = (value: string) => Buffer.from(value).toString("hex");
const canary = "fixture-private-value-never-print";
const tables = ["research_source_objects", "attachment_pages", "research_word_jobs", "research_word_artifact_versions", "experts", "users"];
type Fixture = Awaited<ReturnType<typeof fixture>>;

// Stateful offline client: a real persistent FIFO reader owns the simulated
// connection. Queries/dumps must run while that exact process holds the lock.
const fakeClient = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const cp = require('node:child_process');
const args = process.argv.slice(2);
const dir = process.env.FIXTURE_DIR;
const data = JSON.parse(fs.readFileSync(path.join(dir, 'fixture.json'), 'utf8'));
const mode = process.env.FAULT || '';
const lock = path.join(dir, 'lock-owner');
const held = path.join(dir, 'global-held');
const mark = (event) => fs.appendFileSync(path.join(dir, 'events'), event + '\n');
const die = () => { console.error(process.env.MYSQL_ROOT_PASSWORD); process.exit(7); };
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const owns = () => fs.existsSync(lock) && alive(fs.readFileSync(lock, 'utf8')) && fs.existsSync(held);
const program = path.basename(process.argv[1]);
if (mode === 'hanging-dump') {
  const stage = fs.readdirSync(process.env.BACKUP_DIR).find(name => name.startsWith('.subject-agent-backup-'));
  const fifoStat = stage && fs.statSync(path.join(process.env.BACKUP_DIR, stage, 'lock.fifo'));
  const fifoFds = [];
  for (let fd = 0; fd < 1024; fd++) { try { const s = fs.fstatSync(fd); if (fifoStat && s.dev === fifoStat.dev && s.ino === fifoStat.ino) fifoFds.push(fd); } catch {} }
  mark(program + '-fifo:' + fifoFds.join(',') + ':parent=' + process.ppid);
}
if (program === 'cp' || program === 'tar') {
  const result = cp.spawnSync(program === 'tar' ? '/usr/bin/tar' : '/bin/cp', args, {stdio: 'inherit'});
  if (result.error || result.status !== 0) process.exit(result.status || 1);
  if (program === 'cp' && mode === 'captured-corrupt' && args[1].includes('/objects/')) fs.writeFileSync(args[1], 'changed captured bytes');
  if (program === 'tar' && mode === 'archive-corrupt' && args.includes('-xzf') && args[1].endsWith('/objects-check')) {
    fs.writeFileSync(path.join(args[1], data.keys[0]), 'changed archived bytes');
  }
  process.exit(0);
}
if (!args[0].startsWith('--defaults-extra-file=') || args.some(a => a.includes(process.env.MYSQL_ROOT_PASSWORD))) die();
const optionPath = args[0].split('=').slice(1).join('=');
if ((fs.statSync(optionPath).mode & 0o777) !== 0o600) die();
if (program === 'mysqldump') {
  if (fs.readFileSync(optionPath, 'utf8').split('[mysql]')[0].includes('connect-timeout')) die();
  if (!owns() || !args.includes('--single-transaction') || !args.includes('--skip-lock-tables')) die();
  mark('dump:' + process.pid);
  if (mode === 'config-change') fs.appendFileSync(path.join(process.env.BACKUP_CONFIG_SOURCE, '.env.production'), '\nchanged=true\n');
  if (mode === 'lock-loss') process.kill(Number(fs.readFileSync(lock, 'utf8')), 'SIGKILL');
  if (mode === 'hanging-dump') { setInterval(() => {}, 1000); }
  else {
    console.log('-- MySQL dump fixture\nCREATE TABLE example (id int);');
    if (mode !== 'incomplete-dump') console.log('-- Dump completed on fixture');
    if (mode === 'dump-failure') die();
  }
} else {
  if (!args.includes('--skip-reconnect')) die();
  const sql = args.find(a => a.startsWith('--execute='));
  if (sql) {
    if (!process.env.HELPER_ONLY && !owns()) die();
    const query = sql.slice('--execute='.length);
    if (query.includes('information_schema.TABLES')) {
      const table = query.match(/TABLE_NAME='([^']+)'/)[1];
      if (table === '__subject_agent_restore_guard') { if (mode === 'restore-guard') console.log('BASE TABLE'); }
      else if (Object.hasOwn(data.rows, table) || (table === '__drizzle_migrations' && data.ledger)) console.log('BASE TABLE');
    } else if (query.includes('FROM __drizzle_migrations')) {
      for (const row of data.ledger) console.log(row);
    } else {
      const table = query.match(/ FROM ([a-z_]+)/)[1];
      mark('query:' + table);
      if (mode === 'wrong-shape' && table === 'research_word_jobs') die();
      for (const row of data.rows[table] || []) console.log(row);
    }
  } else {
    if (!args.includes('--unbuffered')) die();
    const input = readline.createInterface({input: process.stdin});
    input.on('close', () => { mark('session-eof'); process.exit(0); });
    let idleCap = false;
    input.on('line', line => {
      if (/SET SESSION wait_timeout=[1-9][0-9]*;/.test(line)) {
        idleCap = true;
      } else if (line.includes('GET_LOCK(')) {
        if (!idleCap) die();
        let acquired = false;
        if (fs.existsSync(lock) && !alive(fs.readFileSync(lock, 'utf8'))) fs.unlinkSync(lock);
        try { fs.writeFileSync(lock, String(process.pid), {flag: 'wx'}); acquired = true; } catch {}
        mark('session:' + process.pid);
        console.log('ACQUIRED|' + process.pid + '|' + (acquired && mode !== 'busy' ? 1 : 0));
      } else if (line.includes('FLUSH TABLES WITH READ LOCK')) {
        if (mode === 'lock-denied') die();
        if (mode !== 'lock-timeout') { fs.writeFileSync(held, String(process.pid)); mark('global-lock'); }
      } else if (line.includes('UNLOCK TABLES')) {
        fs.rmSync(held, {force: true}); mark('global-unlock');
      } else {
        const match = line.match(/CONCAT\('([A-Z]+)\|'/);
        if (!match || (match[1] === 'READY' && mode === 'lock-timeout')) return;
        const owner = mode === 'changed-connection' && match[1] === 'CAPTURED' ? process.pid + 1 : process.pid;
        mark('proof:' + match[1]);
        console.log(match[1] + '|' + owner + '|' + owner);
      }
    });
  }
}
`;

async function fixture(t: TestContext, fault = "") {
  const directory = await mkdtemp(path.join(tmpdir(), "subject-agent-backup-safety-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const backups = path.join(directory, "backups");
  const objects = path.join(directory, "objects");
  const config = path.join(directory, "config");
  for (const dir of [bin, backups, objects, config, path.join(config, "searxng"), path.join(config, "mysql-init")]) {
    await mkdir(dir, { recursive: true });
  }
  for (const file of [".env.production", "docker-compose.production.yml", "nginx.conf", "searxng/settings.yml", "mysql-init/10-runtime-least-privilege.sql"]) {
    await writeFile(path.join(config, file), `${file}=${canary}\n`);
  }
  const rows: Record<string, string[]> = Object.fromEntries(tables.map(table => [table, []]));
  const references: string[] = [];
  const keys: string[] = [];
  for (let index = 0; index < tables.length; index++) {
    const bytes = `durable-object-${index}`;
    const hash = sha(bytes);
    const key = `${index === 1 || index >= 4 ? "image-sha256" : "sha256"}/${hash.slice(0, 2)}/${hash}`;
    keys.push(key);
    await mkdir(path.dirname(path.join(objects, key)), { recursive: true });
    await writeFile(path.join(objects, key), bytes);
    references.push(`${key}\t${hash}\t${Buffer.byteLength(bytes)}\n`);
    rows[tables[index]] = index >= 4
      ? [`avatar\t${hex(`/api/expert-avatar/${hash}/content`)}`]
      : [`object\t${hex(key)}\t${hex(hash)}\t${Buffer.byteLength(bytes)}`];
  }
  rows.research_source_objects.push(rows.research_source_objects[0]);
  rows.experts.push(`avatar\t${hex(`/api/expert-avatar/${keys[1].split("/")[2]}/content`)}`);
  for (const dir of [".tmp", ".image-tmp", "unused"]) {
    await mkdir(path.join(objects, dir));
    await writeFile(path.join(objects, dir, "orphan"), "not referenced");
  }
  const data = { rows, keys, ledger: [sha("migration-1"), sha("migration-2")] as string[] | null };
  await writeFile(path.join(directory, "fixture.json"), JSON.stringify(data));
  for (const command of ["mysql", "mysqldump", "cp", "tar"]) {
    const file = path.join(bin, command);
    await writeFile(file, `#!${process.execPath}\n${fakeClient}`);
    await chmod(file, 0o755);
  }
  const env = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    TMPDIR: directory,
    FIXTURE_DIR: directory,
    FAULT: fault,
    MYSQL_ROOT_PASSWORD: canary,
    MYSQL_HOST: "127.0.0.1",
    MYSQL_PORT: "1", // A real client must never accidentally reach a database.
    MYSQL_DATABASE: "offline_fixture",
    BACKUP_DIR: backups,
    BACKUP_CONFIG_SOURCE: config,
    RESEARCH_OBJECT_BACKUP_SOURCE: objects,
    BACKUP_LOCK_TIMEOUT_SECONDS: "2",
    BACKUP_MAX_DURATION_SECONDS: "25"
  };
  return { directory, backups, objects, config, env, data, references: references.sort().join("") };
}

function execute(f: Fixture, target = script, args: string[] = []) {
  const child = spawn("sh", [target, ...args], { cwd: root, env: f.env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

async function saveData(f: Fixture) {
  await writeFile(path.join(f.directory, "fixture.json"), JSON.stringify(f.data));
}

async function resultFiles(f: Fixture) {
  const names = await readdir(f.backups);
  const results = names.filter(name => name.endsWith(".result"));
  assert.equal(results.length, 1);
  const body = await readFile(path.join(f.backups, results[0]), "utf8");
  assert.match(body, /^format=subject-agent-backup-result\.v1$/m);
  assert.match(body, /^started_at=\d{4}-\d{2}-\d{2}T.+Z$/m);
  assert.match(body, /^completed_at=\d{4}-\d{2}-\d{2}T.+Z$/m);
  assert.doesNotMatch(body, new RegExp(canary));
  assert.equal((await stat(f.backups)).mode & 0o777, 0o700);
  for (const name of names) assert.equal((await stat(path.join(f.backups, name))).mode & 0o777, 0o600);
  return { names, body };
}

async function failed(f: Fixture, expectedReason: RegExp) {
  const run = await execute(f).done;
  assert.notEqual(run.code, 0);
  assert.doesNotMatch(run.stdout + run.stderr, new RegExp(`${canary}|备份完成：`));
  const { names, body } = await resultFiles(f);
  assert.equal(names.length, 1, "Failure must leave only its sanitized durable result");
  assert.match(body, /^status=failure$/m);
  assert.match(body, expectedReason);
  return run;
}

test("v2 capture holds one connection through all sources, validates archives, and exports private canonical references", async t => {
  const f = await fixture(t);
  const run = await execute(f).done;
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /备份完成：/);
  const { names, body } = await resultFiles(f);
  assert.match(body, /^status=success$/m);
  assert.match(body, /^reason_code=OK$/m);
  assert.equal(names.length, 6);
  const manifestName = names.find(name => name.endsWith(".manifest"))!;
  const manifest = Object.fromEntries((await readFile(path.join(f.backups, manifestName), "utf8")).trim().split("\n").map(line => line.split("=")));
  assert.equal(Object.keys(manifest).length, 15);
  assert.equal(manifest.format, "subject-agent-backup.v2");
  assert.equal(manifest.complete, "true");
  assert.equal(manifest.reference_count, "6");
  assert.equal(manifest.migration_count, "2");
  assert.equal(manifest.migration_head, f.data.ledger![1]);
  for (const kind of ["database", "objects", "config", "references"]) {
    assert.match(manifest[`${kind}_file`], /^[A-Za-z0-9._-]+$/);
    assert.equal(sha(await readFile(path.join(f.backups, manifest[`${kind}_file`]))), manifest[`${kind}_sha256`]);
  }
  assert.equal(await readFile(path.join(f.backups, manifest.references_file), "utf8"), f.references);
  const list = spawnSync("/usr/bin/tar", ["-tzf", path.join(f.backups, manifest.objects_file)], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.doesNotMatch(list.stdout, /\.tmp|\.image-tmp|orphan|unused/);
  const events = (await readFile(path.join(f.directory, "events"), "utf8")).split("\n");
  assert.ok(events.indexOf("global-lock") < events.findIndex(value => value.startsWith("dump:")));
  for (const table of tables) assert.ok(events.indexOf(`query:${table}`) < events.indexOf("proof:CAPTURED"));
  assert.ok(events.indexOf("proof:CAPTURED") < events.indexOf("global-unlock"));
  const verified = spawnSync("sh", [path.join(root, "deploy/restore.sh"), path.join(f.backups, manifestName), "--verify-only"], { encoding: "utf8", env: { ...process.env, TMPDIR: f.directory } });
  assert.equal(verified.status, 0, verified.stderr);
  const exported = path.join(f.directory, "exported.tsv");
  f.env = { ...f.env, ...{ HELPER_ONLY: "1" } };
  const exportedResult = await execute(f, helper, [exported]).done;
  assert.equal(exportedResult.code, 0, exportedResult.stderr);
  assert.equal(await readFile(exported, "utf8"), f.references);
  assert.equal((await stat(exported)).mode & 0o777, 0o600);
});

test("historical absent tables and no migration ledger produce a valid empty capture", async t => {
  const f = await fixture(t);
  f.data.rows = {};
  f.data.ledger = null;
  await saveData(f);
  const run = await execute(f).done;
  assert.equal(run.code, 0, run.stderr);
  const { names } = await resultFiles(f);
  const manifest = await readFile(path.join(f.backups, names.find(name => name.endsWith(".manifest"))!), "utf8");
  assert.match(manifest, /^reference_count=0$/m);
  assert.match(manifest, /^migration_count=0$/m);
  assert.match(manifest, /^migration_head=none$/m);
});

test("capture rejects dump, configuration, lock, schema and captured-byte faults without committing", async t => {
  const faults = [
    ["dump-failure", "DUMP_FAILED"], ["incomplete-dump", "DUMP_INCOMPLETE"],
    ["config-change", "CONFIG_CHANGED"], ["wrong-shape", "REFERENCE_QUERY_FAILED"],
    ["lock-loss", "REFERENCE_QUERY_FAILED|LOCK_LOST"], ["changed-connection", "LOCK_LOST"],
    ["busy", "BACKUP_BUSY"], ["lock-denied", "LOCK_LOST"], ["lock-timeout", "LOCK_TIMEOUT"],
    ["captured-corrupt", "OBJECT_HASH_MISMATCH"], ["archive-corrupt", "OBJECT_HASH_MISMATCH"],
    ["restore-guard", "RESTORE_IN_PROGRESS"]
  ];
  for (const [fault, reason] of faults) {
    await t.test(fault, async sub => { await failed(await fixture(sub, fault), new RegExp(`reason_code=(${reason})`)); });
  }
});

test("missing objects/config, links, malformed references and inconsistent size all fail closed", async t => {
  for (const fault of ["missing-file", "missing-root", "missing-config", "missing-settings", "symlink-object", "symlink-config", "invalid-path", "invalid-hash", "invalid-size", "invalid-avatar", "bad-ledger", "zero-byte-avatar"]) {
    await t.test(fault, async sub => {
      const f = await fixture(sub);
      const first = path.join(f.objects, f.data.keys[0]);
      if (fault === "missing-file") await rm(first);
      if (fault === "missing-root") await rm(f.objects, { recursive: true });
      if (fault === "missing-config") await rm(f.config, { recursive: true });
      if (fault === "missing-settings") await rm(path.join(f.config, "searxng/settings.yml"));
      if (fault === "symlink-object") { await rm(first); await symlink(path.join(f.config, "nginx.conf"), first); }
      if (fault === "symlink-config") { await rm(path.join(f.config, "nginx.conf")); await symlink(path.join(f.config, ".env.production"), path.join(f.config, "nginx.conf")); }
      if (fault === "invalid-path") f.data.rows.research_source_objects = [`object\t${hex("../escape")}\t${hex(sha("durable-object-0"))}\t16`];
      if (fault === "invalid-hash") f.data.rows.research_source_objects = [`object\t${hex(f.data.keys[0])}\t${hex("a".repeat(64))}\t16`];
      if (fault === "invalid-size") f.data.rows.research_source_objects = [`object\t${hex(f.data.keys[0])}\t${hex(sha("durable-object-0"))}\t999`];
      if (fault === "invalid-avatar") f.data.rows.users = [`avatar\t${hex("/api/expert-avatar/invalid/content")}`];
      if (fault === "bad-ledger") f.data.ledger = ["not-a-sha256"];
      if (fault === "zero-byte-avatar") {
        const hash = sha("");
        const file = path.join(f.objects, "image-sha256", hash.slice(0, 2), hash);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "");
        f.data.rows.users = [`avatar\t${hex(`/api/expert-avatar/${hash}/content`)}`];
      }
      await saveData(f);
      await failed(f, /reason_code=(OBJECT_|CONFIG_|REFERENCE_|MIGRATION_)/);
    });
  }
});

async function waitForDump(f: Fixture) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const events = await readFile(path.join(f.directory, "events"), "utf8").catch(() => "");
    if (events.includes("dump:")) return events;
    const completed = (await readdir(f.backups)).find(name => name.endsWith(".result"));
    if (completed) {
      const reason = (await readFile(path.join(f.backups, completed), "utf8")).match(/^reason_code=([A-Z_]+)$/m)?.[1];
      assert.fail(`Fixture exited before dump: ${reason}`);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("Fixture never reached the held-lock dump phase");
}

test("TERM and total deadline interrupt a blocked dump, reap the lock connection and persist failure", async t => {
  for (const fault of ["signal", "deadline"]) {
    await t.test(fault, async sub => {
      const f = await fixture(sub, "hanging-dump");
      f.env.BACKUP_MAX_DURATION_SECONDS = "5";
      const running = execute(f);
      const events = await waitForDump(f);
      if (fault === "signal") running.child.kill("SIGTERM");
      const result = await running.done;
      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(canary));
      const { names, body } = await resultFiles(f);
      assert.equal(names.length, 1);
      assert.match(body, new RegExp(`reason_code=${fault === "signal" ? "INTERRUPTED" : "TOTAL_TIMEOUT"}`));
      for (const line of events.split("\n").filter(line => /^(session|dump):/.test(line))) {
        const pid = Number(line.split(":")[1]);
        assert.throws(() => process.kill(pid, 0), /ESRCH/);
      }
    });
  }
});

test("SIGKILL leaves no inherited FIFO in capture children and supervisor releases its lock within the total deadline", async t => {
  const f = await fixture(t, "hanging-dump");
  f.env.BACKUP_MAX_DURATION_SECONDS = "5";
  const running = execute(f);
  const events = await waitForDump(f);
  const exited = new Promise(resolve => running.child.once("exit", (code, signal) => resolve({ code, signal })));
  const pids = events.split("\n").filter(line => /^(session|dump):/.test(line)).map(line => Number(line.split(":")[1]));
  const session = Number(events.split("\n").find(line => line.startsWith("session:"))!.split(":")[1]);
  try {
    running.child.kill("SIGKILL");
    const parentExit = await exited;
    const deadline = Date.now() + 6500;
    let live = true;
    while (live && Date.now() < deadline) {
      try { process.kill(session, 0); } catch { live = false; }
      if (live) await new Promise(resolve => setTimeout(resolve, 25));
    }
    const finalEvents = await readFile(path.join(f.directory, "events"), "utf8");
    assert.deepEqual(parentExit, { code: null, signal: "SIGKILL" });
    assert.equal(live, false, "Independent supervisor must reap its lock client by the total deadline");
    assert.match(finalEvents, /^mysqldump-fifo::parent=/m, "Stalled dump must not inherit any descriptor for the FIFO");
    assert.equal((await readdir(f.backups)).some(name => name.endsWith(".manifest")), false);
  } finally {
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} }
    await running.done;
  }
});

test("named lock prevents simultaneous captures and retention removes only complete owned batches", async t => {
  const f = await fixture(t, "hanging-dump");
  const first = execute(f);
  await waitForDump(f);
  f.env.FAULT = "";
  const second = await execute(f).done;
  assert.notEqual(second.code, 0);
  assert.match(second.stderr, /BACKUP_BUSY/);
  first.child.kill("SIGTERM");
  await first.done;
  const success = await execute(f).done;
  assert.equal(success.code, 0, success.stderr);
  const names = await readdir(f.backups);
  const oldManifest = names.find(name => name.endsWith(".manifest"))!;
  const old = Object.fromEntries((await readFile(path.join(f.backups, oldManifest), "utf8")).trim().split("\n").map(line => line.split("=")));
  const oldDate = new Date("2000-01-01T00:00:00Z");
  await utimes(path.join(f.backups, oldManifest), oldDate, oldDate);
  for (const file of ["subject_agent-unrelated.sql.gz", "research-objects-unrelated.tar.gz", "subject-agent-backup-incomplete.manifest"]) {
    await writeFile(path.join(f.backups, file), "unrelated\n");
    await utimes(path.join(f.backups, file), oldDate, oldDate);
  }
  const next = await execute(f).done;
  assert.equal(next.code, 0, next.stderr);
  const retained = await readdir(f.backups);
  for (const name of [oldManifest, oldManifest.replace(/\.manifest$/, ".result"), old.database_file, old.objects_file, old.config_file, old.references_file]) assert.ok(!retained.includes(name));
  for (const name of ["subject_agent-unrelated.sql.gz", "research-objects-unrelated.tar.gz", "subject-agent-backup-incomplete.manifest"]) assert.ok(retained.includes(name));
  const status = await execute(f, path.join(root, "deploy/backup-status.sh"), ["--check"]).done;
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /^health=ok$/m);
  assert.match(status.stdout, /^invalid_result_count=0$/m);
});
