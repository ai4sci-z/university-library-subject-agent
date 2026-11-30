import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";

export const BACKUP_TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const fixtureFile = fileURLToPath(import.meta.url);
const repo = resolve(dirname(fixtureFile), "../../..");
const rootPassword = "test_root_password";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const safeName = /^[A-Za-z0-9._-]+$/;
const schemaName = /^sw19_[a-f0-9]{24}_(source|restored|rejected)$/;
const vectorConfig = {
  provider: "openai-compatible" as const, baseUrl: "https://sw19-protocol.invalid/v1",
  apiKey: "fake-key-sw19-protocol-only", model: "sw19-protocol", modelVersion: "fixture-v1",
  batchSize: 2, timeoutMs: 1_000, maxAttempts: 1
};
let childStage = "bootstrap";

function requireCanonicalDatabase() {
  assert.ok(process.env.DATABASE_URL === BACKUP_TEST_DATABASE_URL,
    "SW19 requires the exact isolated MySQL 3307 test URL; no database was contacted");
}

function privateError(stage: string, error: unknown): Error {
  const code = error && typeof error === "object" ? String((error as { code?: unknown }).code ?? "") : "";
  return new Error(`SW19 ${stage} failed${/^[A-Z0-9_]{1,64}$/.test(code) ? ` (${code})` : ""}; private command/SQL output withheld`);
}

async function directory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

async function privateFile(path: string, value: string | Buffer) {
  await directory(dirname(path));
  await writeFile(path, value, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function privateTree(path: string, check = false): Promise<void> {
  const stat = await lstat(path);
  assert.ok(!stat.isSymbolicLink(), "fixture artifacts cannot be symlinks");
  assert.ok(stat.isDirectory() || stat.isFile(), "fixture artifacts must be ordinary files/directories");
  const mode = stat.isDirectory() ? 0o700 : 0o600;
  if (check) assert.equal(stat.mode & 0o777, mode, "artifact permissions");
  else await chmod(path, mode);
  if (stat.isDirectory()) for (const entry of await readdir(path)) await privateTree(join(path, entry), check);
}

async function command(binary: string, args: string[], options: {
  input?: string; env?: NodeJS.ProcessEnv; acceptFailure?: boolean; timeout?: number;
} = {}) {
  return new Promise<{ code: number; stdout: string; stderrHash: string }>((resolveResult, reject) => {
    const child = spawn(binary, args, { cwd: repo, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = [];
    const errors = createHash("sha256");
    let safeChildFailure = "";
    let outputSize = 0;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, options.timeout ?? 180_000);
    child.stdout.on("data", (part: Buffer) => {
      outputSize += part.length;
      if (outputSize > 2_000_000) child.kill("SIGKILL");
      else output.push(part);
    });
    child.stderr.on("data", (part: Buffer) => {
      errors.update(part);
      safeChildFailure = part.toString("utf8").match(/SW19_CHILD stage=[a-z-]+ code=[A-Z0-9_]+/)?.[0] ?? safeChildFailure;
    });
    child.stdin.on("error", () => undefined);
    child.once("error", (error) => { clearTimeout(timer); reject(privateError("command launch", error)); });
    child.once("close", (code) => {
      clearTimeout(timer);
      const status = code ?? 128;
      if (timedOut || outputSize > 2_000_000 || (status !== 0 && !options.acceptFailure)) {
        reject(new Error(`SW19 command failed (exit=${status}, timeout=${timedOut})${safeChildFailure ? `; ${safeChildFailure}` : ""}; output withheld`));
      } else resolveResult({ code: status, stdout: Buffer.concat(output).toString("utf8"), stderrHash: errors.digest("hex") });
    });
    child.stdin.end(options.input);
  });
}

function shellQuote(value: string) { return `'${value.replaceAll("'", "'\\''")}'`; }

async function childEnvironment(database: string, objectRoot: string, configuration: string, overrides: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
  assert.match(database, schemaName);
  const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  // env.ts fills missing keys from backend/.env. Reserve every local key with a
  // blank value, without copying any private value into this isolated process.
  const local = await readFile(join(repo, "backend/.env"), "utf8").catch(() => "");
  for (const key of Object.keys(parseEnv(local))) environment[key] = "";
  const databaseUrl = new URL("mysql://root:test_root_password@127.0.0.1:3307/");
  databaseUrl.pathname = database;
  environment.DATABASE_URL = databaseUrl.href;
  return {
    ...environment, NODE_ENV: "test",
    PORT: "8794", DB_POOL_SIZE: "3",
    CORS_ORIGIN: "http://127.0.0.1:5194", FRONTEND_URL: "http://127.0.0.1:5194", OAUTH_ENABLED: "false",
    REDIS_URL: "", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", SILICONFLOW_API_KEY: "",
    DEEPSEEK_API_KEY: "", KIMI_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
    SEARXNG_URL: "", RESEARCH_IMAGE_SANITIZER_URL: "", RESEARCH_IMAGE_SANITIZER_TOKEN: "",
    ...parseEnv(configuration), RESEARCH_OBJECT_STORE_DIR: objectRoot, SW19_CHILD_DATABASE: database, ...overrides
  };
}

type Snapshot = Record<string, { count: number; sha256: string }>;
type Seed = {
  userId: number; outsiderId: number; projectId: number; corpusId: number; resourceId: number;
  imagePageId: string; imageSha256: string; wordVersionId: string; wordSha256: string;
  spaceHash: string; chunkCount: number; embeddingCount: number;
};
type Manifest = Record<string, string>;
type App = { url: string; stop: () => Promise<void> };

export class BackupRestoreFixture {
  readonly id = randomBytes(12).toString("hex");
  readonly sourceDatabase = `sw19_${this.id}_source`;
  readonly restoredDatabase = `sw19_${this.id}_restored`;
  readonly rejectedDatabase = `sw19_${this.id}_rejected`;
  readonly runtime = join(repo, ".runtime/sw19", this.id);
  readonly containerRoot = `/tmp/sw19-${this.id}`;
  readonly reportPath = join(this.runtime, "report.json");
  readonly credentials = { username: `sw19-${this.id}`, password: randomBytes(24).toString("hex"), expectedRole: "user" as const };
  readonly outsiderCredentials = { username: `sw19-outsider-${this.id}`, password: randomBytes(24).toString("hex"), expectedRole: "user" as const };
  seed!: Seed;
  manifest!: Manifest;
  manifestName = "";
  sourceSnapshot: Snapshot = {};
  report: Record<string, unknown> = { format: "sw19-local-drill.v1", protocolVectorsOnly: true, hostDatabasePort: 3307 };
  private container = "";
  private dockerEndpoint = "";
  private root?: mysql.Connection;
  private created = new Set<string>();
  private apps = new Set<App>();
  private readonly syntheticConfiguration = `NODE_ENV=test\nJWT_SECRET=${randomBytes(32).toString("hex")}\nBACKUP_INTERVAL_SECONDS=3600\nBACKUP_KEEP_DAYS=14\nLLM_API_KEY=\nSILICONFLOW_API_KEY=\n`;

  private async connect(database?: string) {
    requireCanonicalDatabase();
    if (database) assert.match(database, schemaName);
    return mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: rootPassword,
      database, timezone: "Z", connectTimeout: 5_000 });
  }

  private async docker(args: string[], options: Parameters<typeof command>[2] = {}) {
    requireCanonicalDatabase();
    assert.ok(this.dockerEndpoint.startsWith("unix:///"), "Docker must use a local Unix socket");
    return command("docker", ["--host", this.dockerEndpoint, ...args], options);
  }

  private async shell(script: string, acceptFailure = false) {
    assert.match(this.container, /^[a-f0-9]{12,64}$/);
    return this.docker(["exec", "-i", this.container, "sh", "-s"], { input: `set -eu\numask 077\n${script}\n`, acceptFailure });
  }

  private mysqlEnvironment(database: string) {
    assert.ok(this.created.has(database), "only fixture-owned schemas may be targeted");
    // Port 3306 here is INSIDE the inspected test container published only on
    // host loopback:3307. No host connection is ever made to port 3306.
    return `export MYSQL_HOST=127.0.0.1 MYSQL_PORT=3306 MYSQL_USER=root MYSQL_ROOT_PASSWORD=test_root_password MYSQL_DATABASE=${shellQuote(database)}\n`;
  }

  async prepare() {
    requireCanonicalDatabase();
    await directory(this.runtime);
    try {
      const context = await command("docker", ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"]);
      this.dockerEndpoint = JSON.parse(context.stdout.trim()) as string;
      assert.ok(this.dockerEndpoint.startsWith("unix:///"), "remote Docker contexts are forbidden");
      const found = await this.docker(["ps", "--filter", "label=com.docker.compose.project=subject-agent-test",
        "--filter", "label=com.docker.compose.service=mysql-test", "--format", "{{.ID}}"]);
      const containers = found.stdout.trim().split(/\s+/).filter(Boolean);
      assert.equal(containers.length, 1, "main must start exactly one existing test MySQL container first");
      this.container = containers[0]!;
      const inspected = await this.docker(["inspect", "--format",
        '{"image":{{json .Config.Image}},"ports":{{json .HostConfig.PortBindings}},"running":{{json .State.Running}}}', this.container]);
      const details = JSON.parse(inspected.stdout) as { image: string; ports: unknown; running: boolean };
      assert.match(details.image, /^mysql:8(?:\.0)?(?:@sha256:[a-f0-9]+)?$/);
      assert.deepEqual(details.ports, { "3306/tcp": [{ HostIp: "127.0.0.1", HostPort: "3307" }] });
      assert.equal(details.running, true);
      this.root = await this.connect();
      await this.root.query("SELECT 1");
      for (const name of [this.sourceDatabase, this.restoredDatabase, this.rejectedDatabase]) {
        assert.match(name, schemaName);
        await this.root.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        this.created.add(name);
      }
      const source = await this.connect(this.sourceDatabase);
      try {
        await migrate(drizzle(source), { migrationsFolder: join(repo, "backend/drizzle") });
        const [rows] = await source.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM __drizzle_migrations");
        assert.equal(Number(rows[0]!.n), 62, "all current migrations must actually execute");
      } finally { await source.end(); }
      await directory(join(this.runtime, "transfer/objects"));
      const seedFile = join(this.runtime, "seed.json");
      const seedEnvironment = await childEnvironment(this.sourceDatabase, join(this.runtime, "transfer/objects"), this.syntheticConfiguration,
        { SW19_SEED_FILE: seedFile, SW19_USERNAME: this.credentials.username, SW19_OUTSIDER_USERNAME: this.outsiderCredentials.username });
      seedEnvironment.SW19_PASSWORD = this.credentials.password;
      seedEnvironment.SW19_OUTSIDER_PASSWORD = this.outsiderCredentials.password;
      await command(process.execPath, ["--import", "tsx", fixtureFile, "--seed"], { env: seedEnvironment });
      this.seed = JSON.parse(await readFile(seedFile, "utf8")) as Seed;
      this.sourceSnapshot = await this.snapshot(this.sourceDatabase);
      for (const table of ["local_users", "site_settings", "resources", "research_corpora", "research_source_objects",
        "research_source_chunks", "research_chunk_embeddings", "research_index_jobs", "attachment_pages", "research_word_artifact_versions"]) {
        assert.ok(this.sourceSnapshot[table]?.count > 0, `source fixture requires ${table}`);
      }
      const config = join(this.runtime, "transfer/config");
      await privateFile(join(config, ".env.production"), this.syntheticConfiguration);
      await privateFile(join(config, "docker-compose.production.yml"), "services: {}\n");
      await privateFile(join(config, "nginx.conf"), "events {}\nhttp {}\n");
      await privateFile(join(config, "searxng/settings.yml"), "use_default_settings: true\n");
      await privateFile(join(config, "mysql-init/10-runtime-least-privilege.sql"), "-- Synthetic drill configuration; never executed.\n");
      await privateTree(this.runtime);
      this.report = { ...this.report, source: this.sourceSnapshot, sourceMigrations: 62,
        chunks: this.seed.chunkCount, embeddings: this.seed.embeddingCount, spaceHash: this.seed.spaceHash };
      await this.writeReport();
      return this;
    } catch (error) {
      this.report.prepareFailure = error instanceof Error && /^SW19 command failed.*; output withheld$/.test(error.message)
        ? error.message : privateError("prepare", error).message;
      await this.cleanup().catch(() => undefined);
      throw privateError("prepare", error);
    }
  }

  getRestoredRuntime() {
    return {
      databaseUrl: `mysql://root:${rootPassword}@127.0.0.1:3307/${this.restoredDatabase}`,
      configDirectory: join(this.runtime, "restored-config"), objectDirectory: join(this.runtime, "restored-objects"),
      credentials: this.credentials, ids: this.seed
    };
  }

  async snapshot(database: string): Promise<Snapshot> {
    assert.ok(this.created.has(database));
    const connection = await this.connect(database);
    try {
      const [tables] = await connection.query<mysql.RowDataPacket[]>(
        "SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME", [database]);
      const result: Snapshot = {};
      for (const table of tables) {
        assert.match(table.name, /^[A-Za-z0-9_]+$/);
        const [rows] = await connection.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${table.name}\``);
        const serialized = rows.map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))))).sort();
        result[table.name] = { count: rows.length, sha256: sha256(serialized.join("\n")) };
      }
      return result;
    } finally { await connection.end(); }
  }

  async backup() {
    assert.ok(this.seed, "prepare must run first");
    const deploy = join(this.runtime, "transfer/deploy");
    await directory(join(deploy, "lib"));
    for (const name of ["backup.sh", "restore.sh", "backup-status.sh"]) await copyFile(join(repo, "deploy", name), join(deploy, name));
    for (const name of await readdir(join(repo, "deploy/lib"))) {
      if (name.endsWith(".sh")) await copyFile(join(repo, "deploy/lib", name), join(deploy, "lib", name));
    }
    await privateTree(join(this.runtime, "transfer"));
    await this.shell(`mkdir ${shellQuote(this.containerRoot)}`);
    await this.docker(["cp", `${join(this.runtime, "transfer")}/.`, `${this.container}:${this.containerRoot}/`]);
    const backupResult = await this.shell(`${this.mysqlEnvironment(this.sourceDatabase)}export BACKUP_DIR=${shellQuote(`${this.containerRoot}/backups`)} BACKUP_CONFIG_SOURCE=${shellQuote(`${this.containerRoot}/config`)} RESEARCH_OBJECT_BACKUP_SOURCE=${shellQuote(`${this.containerRoot}/objects`)}\nsh ${shellQuote(`${this.containerRoot}/deploy/backup.sh`)}`, true);
    if (backupResult.code !== 0) {
      const diagnostic = await this.shell(`for result in ${shellQuote(`${this.containerRoot}/backups`)}/*.result; do [ -f "$result" ] || continue; awk -F= '$1=="reason_code" && $2 ~ /^[A-Z0-9_]+$/ {print $2}' "$result"; done`);
      const reason = diagnostic.stdout.trim();
      this.report.backupFailure = { exitCode: backupResult.code, reasonCode: /^[A-Z0-9_]+$/.test(reason) ? reason : "UNKNOWN", stderrHash: backupResult.stderrHash };
      await this.writeReport();
      assert.equal(backupResult.code, 0, `real backup failed: ${/^[A-Z0-9_]+$/.test(reason) ? reason : "UNKNOWN"}`);
    }
    await this.docker(["cp", `${this.container}:${this.containerRoot}/backups`, join(this.runtime, "backups")]);
    await privateTree(join(this.runtime, "backups"), true);
    const manifests = (await readdir(join(this.runtime, "backups"))).filter((name) => name.endsWith(".manifest"));
    assert.equal(manifests.length, 1, "one real backup must publish exactly one complete manifest");
    this.manifestName = manifests[0]!;
    this.manifest = await this.readManifest(join(this.runtime, "backups", this.manifestName));
    const refs = await readFile(join(this.runtime, "backups", this.manifest.references_file!), "utf8");
    const lines = refs.trimEnd().split("\n").filter(Boolean);
    assert.equal(lines.length, Number(this.manifest.reference_count));
    assert.deepEqual(lines, [...new Set(lines)].sort(), "references must be sorted and deduplicated");
    assert.ok(lines.length >= 3, "upload, Word and image objects are referenced");
    for (const line of lines) {
      const [key, digest, size] = line.split("\t");
      assert.match(key!, /^(?:sha256|image-sha256)\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
      const bytes = await readFile(join(this.runtime, "transfer/objects", key!));
      assert.equal(sha256(bytes), digest);
      assert.equal(bytes.length, Number(size));
    }
    assert.equal(Number(this.manifest.migration_count), 62);
    this.report.backup = { batchId: this.manifest.batch_id, migrations: 62, references: lines.length,
      databaseSha256: this.manifest.database_sha256, configSha256: this.manifest.config_sha256,
      objectsSha256: this.manifest.objects_sha256, referencesSha256: this.manifest.references_sha256 };
    const status = await this.shell(`BACKUP_DIR=${shellQuote(`${this.containerRoot}/backups`)} BACKUP_INTERVAL_SECONDS=3600 sh ${shellQuote(`${this.containerRoot}/deploy/backup-status.sh`)} --check`, true);
    assert.equal(status.code, 0, "real successful batch must pass the read-only scheduler health check");
    this.report.backupStatus = { healthy: true };
    await this.writeReport();
    return this.manifest;
  }

  private async readManifest(path: string) {
    const entries = (await readFile(path, "utf8")).trimEnd().split("\n").map((line) => {
      const split = line.indexOf("=");
      assert.ok(split > 0, "flat manifest line");
      return [line.slice(0, split), line.slice(split + 1)];
    });
    assert.equal(new Set(entries.map(([key]) => key)).size, entries.length, "unique manifest keys");
    const manifest = Object.fromEntries(entries) as Manifest;
    assert.equal(manifest.format, "subject-agent-backup.v2");
    assert.equal(manifest.complete, "true");
    assert.match(manifest.batch_id!, safeName);
    assert.ok(Number.isFinite(Date.parse(manifest.created_at!)), "manifest timestamp");
    for (const kind of ["database", "objects", "config", "references"]) {
      assert.match(manifest[`${kind}_file`]!, safeName);
      assert.match(manifest[`${kind}_sha256`]!, /^[a-f0-9]{64}$/);
      assert.equal(sha256(await readFile(join(dirname(path), manifest[`${kind}_file`]!))), manifest[`${kind}_sha256`]);
    }
    assert.match(manifest.migration_head!, /^[a-f0-9]{64}$/);
    return manifest;
  }

  private async restoreCommand(database: string, label: string, backupDirectory: string, verifyOnly = false) {
    assert.match(label, safeName);
    const objects = `${this.containerRoot}/${label}-objects`;
    const config = `${this.containerRoot}/${label}-config`;
    await this.shell(`mkdir -p ${shellQuote(objects)} ${shellQuote(config)}`);
    return this.shell(`${this.mysqlEnvironment(database)}export RESTORE_CONFIRM_DATABASE=${shellQuote(database)} RESTORE_OBJECT_DIR=${shellQuote(objects)} RESTORE_CONFIG_DIR=${shellQuote(config)} RESTORE_OBJECT_UID=0 RESTORE_OBJECT_GID=0\nsh ${shellQuote(`${this.containerRoot}/deploy/restore.sh`)} ${shellQuote(`${backupDirectory}/${this.manifestName}`)} ${verifyOnly ? "--verify-only" : "--restore"}`, true);
  }

  async verifyOnly() {
    const before = await this.snapshot(this.rejectedDatabase);
    const result = await this.restoreCommand(this.rejectedDatabase, "verify", `${this.containerRoot}/backups`, true);
    assert.equal(result.code, 0, "actual verify-only must accept a valid backup");
    assert.deepEqual(await this.snapshot(this.rejectedDatabase), before);
    await this.assertEmptyDirectories("verify");
    this.report.verifyOnly = { passed: true, targetUnchanged: true };
    await this.writeReport();
  }

  async restore() {
    const result = await this.restoreCommand(this.restoredDatabase, "restored", `${this.containerRoot}/backups`);
    assert.equal(result.code, 0, "actual restore.sh must restore the valid backup");
    const after = await this.snapshot(this.restoredDatabase);
    assert.deepEqual(after, this.sourceSnapshot, "every source table and row fingerprint must survive restore");
    for (const kind of ["objects", "config"]) {
      await this.docker(["cp", `${this.container}:${this.containerRoot}/restored-${kind}`, join(this.runtime, `restored-${kind}`)]);
      await privateTree(join(this.runtime, `restored-${kind}`), true);
    }
    for (const name of [".env.production", "docker-compose.production.yml", "nginx.conf", "searxng/settings.yml", "mysql-init/10-runtime-least-privilege.sql"]) {
      assert.equal(sha256(await readFile(join(this.runtime, "restored-config", name))),
        sha256(await readFile(join(this.runtime, "transfer/config", name))), "restored canonical configuration");
    }
    const refs = await readFile(join(this.runtime, "backups", this.manifest.references_file!), "utf8");
    for (const line of refs.trimEnd().split("\n").filter(Boolean)) {
      const [key, digest, size] = line.split("\t");
      const bytes = await readFile(join(this.runtime, "restored-objects", key!));
      assert.equal(sha256(bytes), digest);
      assert.equal(bytes.length, Number(size));
    }
    this.report.restored = after;
    this.report.restore = { passed: true, configurationMatched: true, referencedBytesMatched: true, restoredMigrations: after.__drizzle_migrations?.count };
    await this.writeReport();
  }

  async backupRestore() { await this.backup(); await this.verifyOnly(); await this.restore(); return this; }

  async verifyCrashLockBound() {
    const maxSeconds = 8;
    const fault = `${this.containerRoot}/crash`;
    const writer = await this.connect(this.rejectedDatabase);
    let pendingWrite: Promise<unknown> | undefined;
    let backupPid = "";
    let dumpPid = "";
    let supervisorPid = "";
    let faultStartedAt = 0;
    let lockSession = 0;
    const observer = this.root!;
    try {
      await writer.query("CREATE TABLE sw19_crash_probe (id INT PRIMARY KEY)");
      const [free] = await observer.query<mysql.RowDataPacket[]>("SELECT IS_FREE_LOCK('subject-agent-backup.v2') AS free");
      assert.equal(Number(free[0]!.free), 1, "crash drill requires the coordinated exclusive backup window");
      const binary = (await this.shell("command -v mysqldump")).stdout.trim();
      assert.match(binary, /^\/(?:usr\/)?bin\/mysqldump$/);
      const wrapper = join(this.runtime, "crash-mysqldump");
      await privateFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$$" > ${shellQuote(`${fault}/dump.pid`)}\nkill -STOP "$$"\nexec ${shellQuote(binary)} "$@"\n`);
      await this.shell(`mkdir -p ${shellQuote(`${fault}/bin`)}`);
      await this.docker(["cp", wrapper, `${this.container}:${fault}/bin/mysqldump`]);
      // Only the transient fault injector needs execute permission; it is never
      // captured in backup artifacts and is removed in the finally block.
      faultStartedAt = performance.now();
      await this.shell(`chmod 700 ${shellQuote(`${fault}/bin/mysqldump`)}\n${this.mysqlEnvironment(this.sourceDatabase)}export BACKUP_DIR=${shellQuote(`${fault}/backups`)} BACKUP_CONFIG_SOURCE=${shellQuote(`${this.containerRoot}/config`)} RESEARCH_OBJECT_BACKUP_SOURCE=${shellQuote(`${this.containerRoot}/objects`)} BACKUP_MAX_DURATION_SECONDS=${maxSeconds} BACKUP_LOCK_TIMEOUT_SECONDS=4\nPATH=${shellQuote(`${fault}/bin`)}:"$PATH" sh ${shellQuote(`${this.containerRoot}/deploy/backup.sh`)} </dev/null >/dev/null 2>&1 &\nprintf '%s\\n' "$!" > ${shellQuote(`${fault}/backup.pid`)}`);
      const deadline = Date.now() + 6_000;
      while (Date.now() < deadline) {
        const found = await this.shell(`if [ -s ${shellQuote(`${fault}/dump.pid`)} ]; then cat ${shellQuote(`${fault}/backup.pid`)} ${shellQuote(`${fault}/dump.pid`)}; fi`);
        if (found.stdout.trim()) {
          [backupPid, dumpPid] = found.stdout.trim().split("\n") as [string, string];
          break;
        }
        await delay(75);
      }
      assert.match(backupPid, /^[1-9][0-9]*$/);
      assert.match(dumpPid, /^[1-9][0-9]*$/);
      const supervisor = await this.shell(`for file in ${shellQuote(`${fault}/backups`)}/.subject-agent-backup-*/lock.pid; do read -r client < "$file"; case "$client" in ''|*[!0-9]*) exit 1;; esac; awk '$1=="PPid:" {print $2}' "/proc/$client/status"; done`);
      supervisorPid = supervisor.stdout.trim();
      assert.match(supervisorPid, /^[1-9][0-9]*$/);
      const noFd = await this.shell(`[ ! -e /proc/${dumpPid}/fd/8 ]`, true);
      assert.equal(noFd.code, 0, "stalled dump must not inherit the persistent MySQL FIFO descriptor");
      const [owned] = await observer.query<mysql.RowDataPacket[]>("SELECT IS_USED_LOCK('subject-agent-backup.v2') AS owner");
      lockSession = Number(owned[0]!.owner);
      assert.ok(lockSession > 0, "actual MySQL lock session must own the named lock");
      const [identity] = await writer.query<mysql.RowDataPacket[]>("SELECT CONNECTION_ID() AS id");
      const writerId = Number(identity[0]!.id);
      let completed = false;
      let writeFailure = false;
      pendingWrite = writer.query("INSERT INTO sw19_crash_probe VALUES (1)").then(
        () => { completed = true; }, () => { writeFailure = true; }
      );
      let blocked = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const [state] = await observer.query<mysql.RowDataPacket[]>("SELECT STATE AS state FROM information_schema.PROCESSLIST WHERE ID = ?", [writerId]);
        if (state[0]?.state === "Waiting for global read lock") { blocked = true; break; }
        await delay(25);
      }
      assert.ok(blocked && !completed, "real FTWRL must demonstrably block a synthetic-schema write before SIGKILL");
      const killedAt = performance.now();
      await this.shell(`kill -KILL ${backupPid}`);
      while (!completed && !writeFailure && performance.now() - killedAt < (maxSeconds + 2) * 1_000) await delay(25);
      const resumedMs = Math.ceil(performance.now() - killedAt);
      assert.ok(completed && !writeFailure, "synthetic write must resume automatically after backup parent SIGKILL");
      const [released] = await observer.query<mysql.RowDataPacket[]>("SELECT IS_FREE_LOCK('subject-agent-backup.v2') AS free, (SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID = ?) AS live", [lockSession]);
      assert.equal(Number(released[0]!.free), 1, "named lock must become available");
      assert.equal(Number(released[0]!.live), 0, "real lock-owning MySQL session must close");
      assert.ok(resumedMs <= maxSeconds * 1_000, "lock release must fit the configured maximum duration");
      const [count] = await writer.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM sw19_crash_probe");
      assert.equal(Number(count[0]!.n), 1);
      this.report.crashBound = { passed: true, maxDurationSeconds: maxSeconds, resumedWithinMs: resumedMs,
        writeBlockedBeforeKill: true, namedLockReleased: true, lockSessionClosed: true, dumpFifoNotInherited: true };
      await this.writeReport();
    } finally {
      // Kill only the two PIDs captured from this UUID-scoped injector. Never
      // search by process name or alter any other backup/session.
      for (const pid of [backupPid, dumpPid]) {
        if (/^[1-9][0-9]*$/.test(pid)) await this.shell(`kill -KILL ${pid} 2>/dev/null || true`).catch(() => undefined);
      }
      if (lockSession > 0) {
        const [live] = await observer.query<mysql.RowDataPacket[]>("SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ? AND DB = ?", [lockSession, this.sourceDatabase]);
        if (live.length) await observer.query(`KILL CONNECTION ${lockSession}`);
      }
      if (pendingWrite) await pendingWrite;
      await writer.end();
      await observer.query(`DROP TABLE IF EXISTS \`${this.rejectedDatabase}\`.sw19_crash_probe`);
      if (/^[1-9][0-9]*$/.test(supervisorPid)) {
        let stopped = false;
        while (performance.now() - faultStartedAt < (maxSeconds + 2) * 1_000) {
          const state = await this.shell(`if [ -f /proc/${supervisorPid}/status ]; then awk '$1=="State:" {print $2}' /proc/${supervisorPid}/status; fi`);
          if (!state.stdout.trim() || state.stdout.trim() === "Z") { stopped = true; break; }
          await delay(100);
        }
        assert.ok(stopped, "independent supervisor must finish its own deadline before the fixture returns");
      }
      await this.shell(`rm -rf ${shellQuote(fault)}`);
    }
  }

  private async assertEmptyDirectories(label: string) {
    const result = await this.shell(`find ${shellQuote(`${this.containerRoot}/${label}-objects`)} ${shellQuote(`${this.containerRoot}/${label}-config`)} -mindepth 1 -print`);
    assert.equal(result.stdout.trim(), "", "rejected/verify-only restore must leave target directories empty");
  }

  async rejectCorruptedArtifact(kind: "database" | "objects" | "config" | "references") {
    const label = `corrupt-${kind}`;
    const folder = `${this.containerRoot}/${label}`;
    await this.shell(`cp -R ${shellQuote(`${this.containerRoot}/backups`)} ${shellQuote(folder)}\nprintf '\\ncorrupted-fixture\\n' >> ${shellQuote(`${folder}/${this.manifest[`${kind}_file`]}`)}`);
    const before = await this.snapshot(this.rejectedDatabase);
    const result = await this.restoreCommand(this.rejectedDatabase, label, folder);
    assert.notEqual(result.code, 0, `corrupted ${kind} must be rejected`);
    assert.deepEqual(await this.snapshot(this.rejectedDatabase), before, "corruption must be rejected before database writes");
    await this.assertEmptyDirectories(label);
    this.report[label] = { rejected: true, targetUnchanged: true };
    await this.writeReport();
  }

  async rejectMissingReference() {
    const label = "missing-reference";
    const folder = `${this.containerRoot}/${label}`;
    const unpacked = `${this.containerRoot}/missing-reference-unpacked`;
    const refs = await readFile(join(this.runtime, "backups", this.manifest.references_file!), "utf8");
    const key = refs.split("\n")[0]!.split("\t")[0]!;
    assert.match(key, /^(?:sha256|image-sha256)\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
    await this.shell(`cp -R ${shellQuote(`${this.containerRoot}/backups`)} ${shellQuote(folder)}\nmkdir ${shellQuote(unpacked)}\ntar -xzf ${shellQuote(`${folder}/${this.manifest.objects_file}`)} -C ${shellQuote(unpacked)}\nrm ${shellQuote(`${unpacked}/${key}`)}\ntar -czf ${shellQuote(`${folder}/${this.manifest.objects_file}`)} -C ${shellQuote(unpacked)} .`);
    const hashed = await this.shell(`sha256sum ${shellQuote(`${folder}/${this.manifest.objects_file}`)}`);
    const digest = hashed.stdout.split(/\s/)[0]!;
    assert.match(digest, /^[a-f0-9]{64}$/);
    const manifest = { ...this.manifest, objects_sha256: digest };
    const path = join(this.runtime, "missing-reference.manifest");
    await privateFile(path, Object.entries(manifest).map(([k, v]) => `${k}=${v}\n`).join(""));
    await this.docker(["cp", path, `${this.container}:${folder}/${this.manifestName}`]);
    const before = await this.snapshot(this.rejectedDatabase);
    const result = await this.restoreCommand(this.rejectedDatabase, label, folder);
    assert.notEqual(result.code, 0, "a hash-valid archive missing a database reference must be rejected");
    assert.deepEqual(await this.snapshot(this.rejectedDatabase), before, "missing references must be detected before import");
    await this.assertEmptyDirectories(label);
    this.report.missingReference = { rejected: true, artifactHashValid: true, targetUnchanged: true };
    await this.writeReport();
  }

  async rejectNonemptyDatabase() {
    const before = await this.snapshot(this.restoredDatabase);
    const result = await this.restoreCommand(this.restoredDatabase, "nonempty", `${this.containerRoot}/backups`);
    assert.notEqual(result.code, 0, "populated restore database must be refused");
    assert.deepEqual(await this.snapshot(this.restoredDatabase), before, "nonempty restore must preserve every business row");
    await this.assertEmptyDirectories("nonempty");
    this.report.nonemptyDatabase = { rejected: true, allRowsUnchanged: true };
    await this.writeReport();
  }

  async startRestoredApp(port = 8794): Promise<App> {
    assert.ok(Number.isSafeInteger(port) && (port === 0 || (port >= 1024 && port <= 65535)));
    const restoredConfiguration = await readFile(join(this.runtime, "restored-config/.env.production"), "utf8");
    assert.equal(sha256(restoredConfiguration), sha256(this.syntheticConfiguration), "app must boot from the backed-up synthetic configuration");
    const restoredJwt = (parseEnv(restoredConfiguration) as Record<string, string>).JWT_SECRET;
    assert.ok(restoredJwt && restoredJwt === (parseEnv(this.syntheticConfiguration) as Record<string, string>).JWT_SECRET, "restored JWT configuration identity");
    this.report.appConfiguration = { sha256: sha256(restoredConfiguration), jwtPresentAndEqual: true };
    await this.writeReport();
    const environment = await childEnvironment(this.restoredDatabase, join(this.runtime, "restored-objects"), restoredConfiguration,
      { PORT: port === 0 ? "8794" : String(port), SW19_BIND_PORT: String(port) });
    const child = spawn(process.execPath, ["--import", "tsx", fixtureFile, "--serve"], {
      cwd: repo, env: environment, stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode) return;
      await new Promise<void>((done) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
        child.once("exit", () => { clearTimeout(timer); done(); });
        child.kill("SIGTERM");
      });
    };
    const app = { url: "", stop };
    this.apps.add(app);
    try {
      await new Promise<void>((ready, reject) => {
        const timer = setTimeout(() => reject(new Error("SW19 restored HTTP app readiness timeout")), 30_000);
        child.once("error", () => { clearTimeout(timer); reject(new Error("SW19 restored HTTP app launch failed")); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error("SW19 restored HTTP app exited before readiness")); });
        child.once("message", (message) => {
          clearTimeout(timer);
          const bound = (message as { port?: number })?.port;
          if (Number.isInteger(bound) && bound! >= 1024 && bound! <= 65535) {
            app.url = `http://127.0.0.1:${bound}`;
            ready();
          } else reject(new Error("SW19 invalid child readiness"));
        });
      });
      return app;
    } catch (error) { await stop(); throw error; }
  }

  async verifyRestoredHttp(port = 0) {
    const app = await this.startRestoredApp(port);
    try {
      const request = async (path: string, init?: RequestInit) => fetch(`${app.url}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
      const login = async (credentials: typeof this.credentials) => {
        const response = await request("/trpc/localAuth.login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(credentials) });
        assert.equal(response.status, 200, "restored password hash must support real HTTP login");
        const payload = await response.json() as { result?: { data?: { token?: string } } };
        const token = payload.result?.data?.token;
        assert.ok(typeof token === "string" && token.length > 30, "real login token required");
        return { "x-local-auth-token": token };
      };
      const headers = await login(this.credentials);
      const outsider = await login(this.outsiderCredentials);
      const input = { projectId: this.seed.projectId, corpusId: this.seed.corpusId, query: "quartzrestore", limit: 10 };
      const query = `?input=${encodeURIComponent(JSON.stringify(input))}`;
      const keyword = await request(`/trpc/researchCorpora.chunks.search${query}`, { headers });
      assert.equal(keyword.status, 200);
      const keywordData = (await keyword.json() as { result: { data: { mode: string; items: unknown[] } } }).result.data;
      assert.equal(keywordData.mode, "keyword_fallback");
      assert.ok(keywordData.items.length > 0, "restored chunks must be keyword-searchable");
      const vector = await request(`/fixture/vector${query}`, { headers });
      assert.equal(vector.status, 200);
      const vectorData = await vector.json() as { mode: string; items: { vectorRank: number | null }[] };
      assert.equal(vectorData.mode, "hybrid");
      assert.ok(vectorData.items.some((item) => item.vectorRank !== null), "restored vectors must match their embedding space");
      for (const access of [undefined, outsider]) {
        const denied = await request(`/fixture/vector${query}`, { headers: access });
        assert.ok([401, 403, 404].includes(denied.status), "vector fixture must retain real authentication and ACL");
        const realDenied = await request(`/trpc/researchCorpora.chunks.search${query}`, { headers: access });
        assert.ok([401, 403, 404].includes(realDenied.status), "actual keyword route must retain ACL after restore");
      }
      for (const [path, digest] of [
        [`/api/research-images/pages/${this.seed.imagePageId}/content?projectId=${this.seed.projectId}`, this.seed.imageSha256],
        [`/api/research-word/versions/${this.seed.wordVersionId}/download?projectId=${this.seed.projectId}`, this.seed.wordSha256],
        [`/api/expert-avatar/${this.seed.imageSha256}/content`, this.seed.imageSha256]
      ]) {
        const response = await request(path!, { headers });
        assert.equal(response.status, 200, "restored image/avatar/Word download");
        assert.equal(sha256(Buffer.from(await response.arrayBuffer())), digest, "restored HTTP bytes must match the backup");
      }
      this.report.http = { login: true, keywordHits: keywordData.items.length, vectorHits: vectorData.items.length,
        aclPreserved: true, imageDownload: true, avatarDownload: true, wordDownload: true, externalRequests: 0 };
      await this.writeReport();
    } finally { await app.stop(); }
  }

  async writeReport() { await privateFile(this.reportPath, `${JSON.stringify(this.report, null, 2)}\n`); }

  async cleanup() {
    const failures: string[] = [];
    for (const app of this.apps) await app.stop().catch(() => failures.push("app"));
    if (this.root) {
      for (const database of this.created) {
        assert.match(database, schemaName);
        await this.root.query(`DROP DATABASE \`${database}\``).then(() => this.created.delete(database), () => failures.push("schema"));
      }
      await this.root.end().catch(() => failures.push("connection"));
      this.root = undefined;
    }
    if (this.container) {
      assert.match(this.containerRoot, /^\/tmp\/sw19-[a-f0-9]{24}$/);
      await this.shell(`rm -rf ${shellQuote(this.containerRoot)}`).catch(() => failures.push("container-temporary-files"));
    }
    // Keep only the redacted report. Dumps, configuration and account material
    // are private transient artifacts, not retained evidence.
    for (const name of await readdir(this.runtime).catch(() => [])) {
      if (name !== "report.json") await rm(join(this.runtime, name), { recursive: true, force: true });
    }
    this.report.cleanup = { passed: failures.length === 0, remainingSchemas: this.created.size };
    await this.writeReport();
    assert.deepEqual(failures, [], "fixture cleanup must finish before returning");
  }
}

export async function prepareBackupRestoreFixture() { return new BackupRestoreFixture().prepare(); }

async function fixtureApplication() {
  const { Hono } = await import("hono");
  const { cors } = await import("hono/cors");
  const { fetchRequestHandler } = await import("@trpc/server/adapters/fetch");
  const { appRouter } = await import("../../src/api/root.ts");
  const { createContext } = await import("../../src/trpc.ts");
  const { getHonoRequestContext, registerHonoRoute } = await import("../../src/hono-access.ts");
  const { requireProjectAccess } = await import("../../src/lib/research-project-access.ts");
  const { searchResearchCorpus } = await import("../../src/lib/research-embedding.ts");
  const app = new Hono();
  app.use("*", cors({ origin: ["http://127.0.0.1:5194", "http://localhost:5194"],
    allowHeaders: ["content-type", "x-local-auth-token", "authorization"], credentials: true }));
  registerHonoRoute(app, "researchIngestionUpload", (await import("../../src/api/research-ingestion-upload.ts")).uploadResearchIngestion);
  registerHonoRoute(app, "researchWordDownload", (await import("../../src/api/research-word-download.ts")).downloadResearchWordArtifact);
  registerHonoRoute(app, "researchImageContent", (await import("../../src/api/research-image-content.ts")).downloadResearchImagePage);
  registerHonoRoute(app, "expertAvatarContent", (await import("../../src/api/expert-avatar.ts")).downloadExpertAvatar);
  app.all("/trpc/*", (c) => fetchRequestHandler({ endpoint: "/trpc", req: c.req.raw, router: appRouter, createContext }));
  // This test-only transport injects the proven embedding protocol dependency;
  // identity/session/project authorization still use the production functions.
  app.get("/fixture/vector", async (c) => {
    const context = await getHonoRequestContext(c);
    if (!context.user) return c.json({ ok: false }, 401);
    const { z } = await import("zod");
    const input = z.object({ projectId: z.number().int().positive(), corpusId: z.number().int().positive(),
      query: z.string().min(1).max(500), limit: z.number().int().min(1).max(50) }).parse(JSON.parse(c.req.query("input") ?? "{}"));
    try { await requireProjectAccess(input.projectId, context.user.id, "read"); }
    catch { return c.json({ ok: false }, 404); }
    return c.json(await searchResearchCorpus({ ...input, config: vectorConfig, dependencies: { fetch: protocolFetch } }));
  });
  app.get("/health", (c) => c.json({ ok: true }));
  app.onError((_error, c) => c.json({ ok: false }, 500));
  return app;
}

const protocolFetch: typeof fetch = async (url, init) => {
  assert.equal(String(url), `${vectorConfig.baseUrl}/embeddings`);
  const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
  assert.equal(body.model, vectorConfig.model);
  assert.ok(body.input.length > 0 && body.input.every((item) => typeof item === "string"));
  return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [1, 0.25, 0.5] })) });
};

async function seedSource() {
  childStage = "seed-imports";
  const { db, pool } = await import("../../src/db/client.ts");
  const schema = await import("../../src/db/schema.ts");
  const { eq } = await import("drizzle-orm");
  try {
    const actor = async (username: string, password: string) => {
      const [created] = await db.insert(schema.users).values({ name: username, email: `${username}@example.invalid`, role: "user" });
      const id = Number(created.insertId);
      const salt = randomBytes(16).toString("hex");
      await db.insert(schema.localUsers).values({ userId: id, username, displayName: username, email: `${username}@example.invalid`,
        role: "user", status: "active", emailVerifiedAt: new Date(), passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}` });
      return id;
    };
    childStage = "accounts";
    const userId = await actor(process.env.SW19_USERNAME!, process.env.SW19_PASSWORD!);
    const outsiderId = await actor(process.env.SW19_OUTSIDER_USERNAME!, process.env.SW19_OUTSIDER_PASSWORD!);
    await db.insert(schema.siteSettings).values({ settingKey: "sw19_restore_marker", settingValue: { intervalSeconds: 3600, keepDays: 14 } });
    const [resource] = await db.insert(schema.resources).values({ title: "SW19 quartzrestore resource", resourceType: "paper", subject: "computer", status: "published", description: "Synthetic local restore drill" });
    const [project] = await db.insert(schema.researchProjects).values({ ownerId: userId, title: "SW19 quartzrestore research" });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values({ projectId, userId, role: "owner" });
    const [corpus] = await db.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId, name: "SW19 corpus", createdBy: userId });
    const corpusId = Number(corpus.insertId);
    childStage = "source-login";
    const app = await fixtureApplication();
    const login = await app.request("/trpc/localAuth.login", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: process.env.SW19_USERNAME, password: process.env.SW19_PASSWORD, expectedRole: "user" }) });
    assert.equal(login.status, 200);
    const token = (await login.json() as { result: { data: { token: string } } }).result.data.token;
    assert.ok(token);
    const text = Buffer.from("# SW19 quartzrestore\n\nquartzrestore validates immutable source bytes and restored research indexes.\n\n## Evidence\n\nquartzrestore is synthetic content; no external services are used.\n");
    childStage = "source-upload";
    const upload = await app.request(`/api/research-ingestions/upload?projectId=${projectId}&corpusId=${corpusId}`, {
      method: "POST", headers: { "x-local-auth-token": token, "content-type": "text/markdown", "content-length": String(text.length),
        "x-file-name": "sw19-source.md", "x-idempotency-key": randomUUID(), "x-license-confirmed": "true" }, body: new Uint8Array(text)
    });
    assert.equal(upload.status, 202, "real upload handler must persist source/object/job lineage");
    childStage = "source-ingestion";
    const { runOneResearchIngestionJob } = await import("../../src/lib/research-ingestion-worker.ts");
    assert.equal(await runOneResearchIngestionJob({ owner: "sw19-fixture" }), "completed");
    childStage = "source-index";
    const { enqueueResearchIndexes } = await import("../../src/lib/research-index-store.ts");
    const { runOneResearchIndex } = await import("../../src/lib/research-index-worker.ts");
    const jobs = await enqueueResearchIndexes({ projectId, corpusId, requestKey: randomUUID() }, { id: userId, name: "SW19", role: "user" }, vectorConfig);
    assert.equal(jobs.items.length, 1);
    for (const job of jobs.items) assert.equal((await runOneResearchIndex({ runId: job.id, config: vectorConfig, dependencies: { fetch: protocolFetch } })).status, "completed");
    const { researchEmbeddingSpaceHash } = await import("../../src/lib/research-embedding.ts");
    const chunks = await db.select().from(schema.researchSourceChunks);
    const embeddings = await db.select().from(schema.researchChunkEmbeddings);
    const spaceHash = researchEmbeddingSpaceHash(vectorConfig);
    assert.ok(chunks.length > 0);
    assert.equal(embeddings.length, chunks.length);
    assert.ok(embeddings.every((row) => row.status === "ready" && row.spaceHash === spaceHash && row.dimensions === 3));

    childStage = "source-image";
    const { syntheticPng } = await import("./research-image-security-fixtures.ts");
    const png = syntheticPng();
    const imageSha256 = sha256(png);
    const sourceSha256 = sha256("synthetic image source before metadata removal");
    const imageKey = `image-sha256/${imageSha256.slice(0, 2)}/${imageSha256}`;
    await privateFile(join(process.env.RESEARCH_OBJECT_STORE_DIR!, imageKey), png);
    const [attachment] = await db.insert(schema.projectAttachments).values({
      publicId: randomUUID(), projectId, title: "SW19 fixture image", originalFilename: "fixture.png", sourceSha256,
      sourceByteSize: png.length, sourceMimeType: "image/png", sourceFormat: "png", encodedWidth: 1, encodedHeight: 1,
      displayWidth: 1, displayHeight: 1, pixelCount: 1, metadataKinds: [], status: "ready", requestKey: randomUUID(),
      inputHash: sha256("sw19-image"), license: "fixture", sanitizerPolicyVersion: "fixture-v1", createdBy: userId
    });
    const imagePageId = randomUUID();
    await db.insert(schema.attachmentPages).values({ publicId: imagePageId, projectId, attachmentId: Number(attachment.insertId),
      attachmentSha256: imageSha256, sourceSha256, byteSize: png.length, storageProvider: "local", storageBucket: "research",
      storageKey: imageKey, width: 1, height: 1, pixelCount: 1, orientationNormalized: true, metadataStripped: true,
      staticImage: true, sanitizerVersion: "fixture-v1", decoderVersion: "fixture-v1" });
    await db.insert(schema.experts).values({ name: "SW19 fixture expert", title: "Researcher", institution: "Local fixture",
      subject: "computer", verified: true, isActive: true, avatarUrl: `/api/expert-avatar/${imageSha256}/content` });

    childStage = "source-word";
    const { generateResearchWordExport } = await import("../../src/lib/research-word-export.ts");
    const revisionHash = sha256("SW19 quartzrestore Word manuscript");
    const word = generateResearchWordExport({ revision: { projectPublicId: randomUUID(), manuscriptPublicId: randomUUID(),
      revisionPublicId: randomUUID(), revisionNumber: 1, revisionContentHash: revisionHash, title: "SW19 restored Word",
      sections: [{ sectionKey: "evidence", heading: "Evidence", level: 1, sortOrder: 0,
        blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "quartzrestore research evidence" }] }] }] }, references: [],
      provenance: { pipelineVersion: "sw19-fixture-v1", sourceSnapshotHashes: [] } });
    const wordKey = `sha256/${word.sha256.slice(0, 2)}/${word.sha256}`;
    await privateFile(join(process.env.RESEARCH_OBJECT_STORE_DIR!, wordKey), word.bytes);
    const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: "SW19 restored Word", createdBy: userId });
    const manuscriptId = Number(manuscript.insertId);
    const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
      contentHash: revisionHash, idempotencyKey: randomUUID(), createdBy: userId });
    const revisionId = Number(revision.insertId);
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, manuscriptId));
    const [artifact] = await db.insert(schema.researchWordArtifacts).values({ publicId: randomUUID(), projectId, manuscriptId, title: "SW19 Word", createdBy: userId });
    const artifactId = Number(artifact.insertId);
    const provenance = { generatorVersion: "fixture-v1", presetVersion: "fixture-v1", schemaVersion: "fixture-v1", equationPolicy: "fixture-v1", toolchainVersion: "fixture-v1" };
    const lineage = { projectId, manuscriptId, revisionId, revisionContentHash: revisionHash, artifactId };
    const [wordJob] = await db.insert(schema.researchWordJobs).values({ publicId: randomUUID(), ...lineage, ...provenance,
      direction: "export", sourceKind: "manuscript_revision", requestKey: randomUUID(), inputHash: revisionHash,
      status: "completed", phase: "persist", createdBy: userId, completedAt: new Date(),
      packageGateStatus: "passed", packageGateResultHash: sha256("fixture-package"), reopenGateStatus: "passed",
      reopenGateResultHash: sha256("fixture-reopen"), renderGateStatus: "passed", renderGateResultHash: sha256("fixture-render") });
    const wordVersionId = randomUUID();
    await db.insert(schema.researchWordArtifactVersions).values({ publicId: wordVersionId, ...lineage, ...provenance,
      exportJobId: Number(wordJob.insertId), versionNo: 1, objectSha256: word.sha256, byteSize: word.bytes.length,
      mimeType: word.mediaType, storageProvider: "local", storageBucket: "research", storageKey: wordKey, filename: word.filename,
      packageGateStatus: "passed", packageGateResultHash: sha256("fixture-package"), reopenGateStatus: "passed",
      reopenGateResultHash: sha256("fixture-reopen"), renderGateStatus: "passed", renderGateResultHash: sha256("fixture-render"),
      pageCount: 1, createdBy: userId });
    // The Word/image rows are storage-reference protocol fixtures. These flags
    // are not evidence that a renderer or image sanitizer was run in this drill.
    const seed: Seed = { userId, outsiderId, projectId, corpusId, resourceId: Number(resource.insertId), imagePageId,
      imageSha256, wordVersionId, wordSha256: word.sha256, spaceHash, chunkCount: chunks.length, embeddingCount: embeddings.length };
    await privateFile(process.env.SW19_SEED_FILE!, `${JSON.stringify(seed)}\n`);
  } finally { await pool.end(); }
}

async function childMain() {
  const database = process.env.SW19_CHILD_DATABASE ?? "";
  assert.match(database, schemaName);
  assert.ok(process.env.DATABASE_URL === `mysql://root:${rootPassword}@127.0.0.1:3307/${database}`);
  process.umask(0o077);
  // Source upload uses app.request; restored app accepts real loopback HTTP.
  // No code in either child can dispatch fetch to an external service.
  globalThis.fetch = async () => { throw new Error("SW19 external HTTP disabled"); };
  if (process.argv[2] === "--seed") return seedSource();
  assert.equal(process.argv[2], "--serve");
  const { serve } = await import("@hono/node-server");
  const app = await fixtureApplication();
  const { pool } = await import("../../src/db/client.ts");
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: Number(process.env.SW19_BIND_PORT) }, (info) => process.send?.({ port: info.port }));
  process.on("SIGTERM", () => { server.close(() => { void pool.end().then(() => process.exit(0)); }); });
}

if (process.argv[1] && resolve(process.argv[1]) === fixtureFile) {
  childMain().catch((error: unknown) => {
    let cause = error;
    let code = "UNKNOWN";
    for (let i = 0; i < 4 && cause && typeof cause === "object"; i++) {
      const candidate = String((cause as { code?: unknown }).code ?? "");
      if (/^[A-Z0-9_]{1,64}$/.test(candidate)) code = candidate;
      cause = (cause as { cause?: unknown }).cause;
    }
    process.stderr.write(`SW19_CHILD stage=${childStage} code=${code}\n`);
    process.exit(1);
  });
}
