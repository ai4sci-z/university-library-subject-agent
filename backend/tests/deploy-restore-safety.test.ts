import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const script = join(root, "deploy/restore.sh");
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const requiredConfig = [".env.production", "docker-compose.production.yml", "nginx.conf", "searxng/settings.yml", "mysql-init/10-runtime-least-privilege.sql"];

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "restore-safety-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const backup = join(directory, "batch");
  const objects = join(directory, "objects");
  const config = join(directory, "config");
  const restoredObjects = join(directory, "restored-objects");
  const restoredConfig = join(directory, "restored-config");
  for (const folder of [backup, objects, config, restoredObjects, restoredConfig]) await mkdir(folder);
  const bytes = Buffer.from("A genuine local restore fixture object\n");
  const hash = digest(bytes);
  const key = `sha256/${hash.slice(0, 2)}/${hash}`;
  await mkdir(join(objects, "sha256", hash.slice(0, 2)), { recursive: true });
  await writeFile(join(objects, key), bytes);
  for (const file of requiredConfig) {
    await mkdir(resolve(config, file, ".."), { recursive: true });
    await writeFile(join(config, file), "# synthetic configuration; contains no credentials\n");
  }
  const database = "database.sql.gz", objectFile = "objects.tar.gz", configFile = "config.tar.gz", references = "references.tsv";
  await writeFile(join(backup, database), gzipSync("-- synthetic dump\nCREATE TABLE fixture(id INT);\n-- Dump completed on fixture\n"));
  await writeFile(join(backup, references), `${key}\t${hash}\t${bytes.length}\n`);
  const archive = (source: string, file: string, names: string[]) => {
    const result = spawnSync("tar", ["-czf", join(backup, file), "-C", source, ...names], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  archive(objects, objectFile, ["sha256"]);
  archive(config, configFile, requiredConfig);
  const manifest = join(backup, "batch.manifest");
  async function refresh() {
    const fields: Record<string, string> = { format: "subject-agent-backup.v2", batch_id: "fixture-batch", created_at: "2026-09-17T00:00:00Z",
      database_file: database, database_sha256: digest(await readFile(join(backup, database))),
      objects_file: objectFile, objects_sha256: digest(await readFile(join(backup, objectFile))),
      config_file: configFile, config_sha256: digest(await readFile(join(backup, configFile))),
      references_file: references, references_sha256: digest(await readFile(join(backup, references))),
      reference_count: "1", migration_count: "0", migration_head: "none", complete: "true" };
    await writeFile(manifest, Object.entries(fields).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
  }
  await refresh();
  const run = (mode = "--verify-only", extra: NodeJS.ProcessEnv = {}) => spawnSync("sh", [script, manifest, mode], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { PATH: process.env.PATH, TMPDIR: directory, MYSQL_DATABASE: "restore_fixture", RESTORE_CONFIRM_DATABASE: "restore_fixture",
      MYSQL_ROOT_PASSWORD: "fake-password-restore", RESTORE_OBJECT_DIR: restoredObjects, RESTORE_CONFIG_DIR: restoredConfig, ...extra }
  });
  return { directory, backup, objects, config, restoredObjects, restoredConfig, manifest, key, bytes, references,
    objectFile, configFile, database, refresh, archive, run };
}

test("restore verification checks actual archive bytes without database access or target writes", async (t) => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Backup verified: batch=fixture-batch references=1 migrations=0/);
  assert.deepEqual(await readdir(f.restoredObjects), []);
  assert.deepEqual(await readdir(f.restoredConfig), []);
});

for (const kind of ["database", "objects", "config", "references"] as const) {
  test(`restore rejects corrupt ${kind} before touching destinations`, async (t) => {
    const f = await fixture(t);
    const filename = { database: f.database, objects: f.objectFile, config: f.configFile, references: f.references }[kind];
    await writeFile(join(f.backup, filename), "corrupted");
    const result = f.run("--restore");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /artifact digest mismatch/);
    assert.deepEqual(await readdir(f.restoredObjects), []);
    assert.deepEqual(await readdir(f.restoredConfig), []);
  });
}

test("manifest duplicate fields and executable values are rejected as data", async (t) => {
  const f = await fixture(t);
  const original = await readFile(f.manifest, "utf8");
  await writeFile(f.manifest, original + "complete=true\n");
  assert.match(f.run().stderr, /duplicate manifest fields/);
  const marker = join(f.directory, "must-not-execute");
  await writeFile(f.manifest, original.replace("batch_id=fixture-batch", `batch_id=$(touch ${marker})`));
  assert.match(f.run().stderr, /invalid batch identifier/);
  assert.equal((await readdir(f.directory)).includes("must-not-execute"), false);
});

test("linked artifacts and linked archive entries cannot escape restore staging", async (t) => {
  const f = await fixture(t);
  const copy = await readFile(join(f.backup, f.configFile));
  await writeFile(join(f.directory, "external.tar.gz"), copy);
  await rm(join(f.backup, f.configFile));
  await symlink(join(f.directory, "external.tar.gz"), join(f.backup, f.configFile));
  assert.match(f.run().stderr, /linked artifact/);
  await rm(join(f.backup, f.configFile));
  await writeFile(join(f.backup, f.configFile), copy);
  await rm(join(f.objects, f.key));
  await symlink(join(f.config, ".env.production"), join(f.objects, f.key));
  f.archive(f.objects, f.objectFile, ["sha256"]);
  await f.refresh();
  assert.match(f.run().stderr, /link or special file/);
});

test("a valid archive hash cannot conceal wrong object bytes or missing configuration", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.objects, f.key), Buffer.alloc(f.bytes.length, 65));
  f.archive(f.objects, f.objectFile, ["sha256"]);
  await f.refresh();
  assert.match(f.run().stderr, /object content mismatch/);
  await writeFile(join(f.objects, f.key), f.bytes);
  f.archive(f.objects, f.objectFile, ["sha256"]);
  f.archive(f.config, f.configFile, requiredConfig.filter((name) => name !== ".env.production"));
  await f.refresh();
  assert.match(f.run().stderr, /required configuration is absent/);
});

test("unexpected archive paths and database switching are rejected before import", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.config, "unexpected.txt"), "must not be installed");
  f.archive(f.config, f.configFile, [...requiredConfig, "unexpected.txt"]);
  await f.refresh();
  assert.match(f.run().stderr, /unexpected configuration path/);
  f.archive(f.config, f.configFile, requiredConfig);
  await writeFile(join(f.backup, f.database), gzipSync("USE another_database;\nCREATE TABLE fixture(id INT);\n"));
  await f.refresh();
  assert.match(f.run("--restore").stderr, /multi-database SQL/);
  assert.deepEqual(await readdir(f.restoredObjects), []);
  assert.deepEqual(await readdir(f.restoredConfig), []);
});

test("missing and duplicate object references cannot be declared complete", async (t) => {
  const f = await fixture(t);
  const reference = await readFile(join(f.backup, f.references), "utf8");
  await writeFile(join(f.backup, f.references), reference + reference);
  await f.refresh();
  assert.match(f.run().stderr, /invalid object reference list/);
  await writeFile(join(f.backup, f.references), reference);
  await rm(join(f.objects, f.key));
  f.archive(f.objects, f.objectFile, ["sha256"]);
  await f.refresh();
  assert.match(f.run().stderr, /archive and reference list disagree/);
});

test("unterminated references cannot bypass the final object digest check", async (t) => {
  const f = await fixture(t);
  const reference = await readFile(join(f.backup, f.references), "utf8");
  await writeFile(join(f.backup, f.references), reference.trimEnd());
  await writeFile(join(f.objects, f.key), Buffer.alloc(f.bytes.length, 65));
  f.archive(f.objects, f.objectFile, ["sha256"]);
  await f.refresh();
  await writeFile(f.manifest, (await readFile(f.manifest, "utf8")).replace("reference_count=1", "reference_count=0"));
  const result = f.run();
  assert.notEqual(result.status, 0, "a hash-valid malformed list must not skip object verification");
  assert.match(result.stderr, /references must be sorted and newline-terminated/);
  assert.deepEqual(await readdir(f.restoredObjects), []);
  assert.deepEqual(await readdir(f.restoredConfig), []);
});

test("restore refuses an existing database and never runs the SQL import", async (t) => {
  const f = await fixture(t);
  const bin = join(f.directory, "bin");
  await mkdir(bin);
  const calls = join(f.directory, "mysql-calls");
  await writeFile(join(bin, "mysql"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RESTORE_TEST_CALLS"\nprintf "1\\n"\n');
  await chmod(join(bin, "mysql"), 0o700);
  const result = f.run("--restore", { PATH: `${bin}:${process.env.PATH}`, RESTORE_TEST_CALLS: calls });
  // The helper is delivered alongside restore.sh; no fake mysql import is needed.
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target database must be empty/);
  const commands = await readFile(calls, "utf8");
  assert.match(commands, /COUNT\(\*\)/);
  assert.match(commands, /--protocol=tcp/, "localhost must not silently bypass the selected port using a socket");
  assert.doesNotMatch(commands, /CREATE|DROP|INSERT/);
  assert.deepEqual(await readdir(f.restoredObjects), []);
  assert.deepEqual(await readdir(f.restoredConfig), []);
});

test("restore requires target confirmation and empty directories", async (t) => {
  const f = await fixture(t);
  assert.match(f.run("--restore", { RESTORE_CONFIRM_DATABASE: "wrong_target" }).stderr, /explicit target/);
  await writeFile(join(f.restoredObjects, "keep.txt"), "existing data");
  assert.match(f.run("--restore").stderr, /directories must be empty/);
  assert.equal(await readFile(join(f.restoredObjects, "keep.txt"), "utf8"), "existing data");
});

test("concurrent restorers for different databases cannot share a configuration destination", { timeout: 20_000 }, async (t) => {
  let stop = async () => {};
  t.after(() => stop());
  const f = await fixture(t);
  const tool = join(f.directory, "tool"), bin = join(f.directory, "bin");
  const ready = join(f.directory, "ready"), gate = join(f.directory, "gate");
  await mkdir(join(tool, "lib"), { recursive: true });
  await mkdir(bin);
  await copyFile(script, join(tool, "restore.sh"));
  await writeFile(join(tool, "lib/backup-objects.sh"), '#!/bin/sh\ncp "$RESTORE_EXPECTED_REFERENCES" "$1"\n');
  await writeFile(join(bin, "mysql"), `#!/bin/sh
case "$*" in
  *"CREATE TABLE __subject_agent_restore_guard"*)
    : > "$RESTORE_READY"
    while [ ! -f "$RESTORE_GATE" ]; do sleep 0.02; done ;;
  *"SELECT COUNT(*)"*) printf '0\\n' ;;
  *"DROP TABLE"*) : ;;
  *) cat >/dev/null ;;
esac
`);
  await chmod(join(bin, "mysql"), 0o700);
  const environment = { PATH: `${bin}:${process.env.PATH}`, TMPDIR: f.directory,
    MYSQL_DATABASE: "restore_first", RESTORE_CONFIRM_DATABASE: "restore_first", MYSQL_ROOT_PASSWORD: "fake-password-restore",
    RESTORE_OBJECT_DIR: f.restoredObjects, RESTORE_CONFIG_DIR: f.restoredConfig,
    RESTORE_OBJECT_UID: String(process.getuid!()), RESTORE_OBJECT_GID: String(process.getgid!()),
    RESTORE_EXPECTED_REFERENCES: join(f.backup, f.references), RESTORE_READY: ready, RESTORE_GATE: gate };
  const first = spawn("sh", [join(tool, "restore.sh"), f.manifest, "--restore"], { env: environment });
  let firstError = "";
  first.stderr.on("data", (chunk) => { firstError += String(chunk); });
  first.stdout.resume();
  const completed = new Promise<number | null>((resolveCode) => first.once("close", resolveCode));
  stop = async () => {
    if (first.exitCode === null && first.signalCode === null) {
      await writeFile(gate, "release");
      first.kill("SIGTERM");
    }
    await completed;
  };
  const deadline = Date.now() + 8_000;
  while (!(await readdir(f.directory)).includes("ready") && Date.now() < deadline) await delay(20);
  assert.ok((await readdir(f.directory)).includes("ready"), firstError || "first restore must hold both destination locks");
  const secondObjects = join(f.directory, "second-objects");
  await mkdir(secondObjects);
  const second = spawnSync("sh", [join(tool, "restore.sh"), f.manifest, "--restore"], {
    env: { ...environment, MYSQL_DATABASE: "restore_second", RESTORE_CONFIRM_DATABASE: "restore_second", RESTORE_OBJECT_DIR: secondObjects },
    encoding: "utf8", timeout: 5_000
  });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /directories must be empty|already being restored/);
  assert.deepEqual(await readdir(secondObjects), []);
  await writeFile(gate, "release");
  assert.equal(await completed, 0, firstError);
  assert.equal(await readFile(join(f.restoredConfig, ".env.production"), "utf8"), await readFile(join(f.config, ".env.production"), "utf8"));
  assert.equal((await readdir(f.restoredConfig)).includes(".subject-agent-restore.lock"), false);
  assert.equal((await readdir(f.restoredObjects)).includes(".subject-agent-restore.lock"), false);
});
