import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import type { ResearchWordJobRow, ResearchWordToolchainConfig } from "../src/lib/research-word-store.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Word upgrade integration requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
const MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
const UPGRADE_MESSAGE = "导出功能已更新，请重新导出此文稿版本。";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const legacyConfig: ResearchWordToolchainConfig = {
  generatorVersion: "ooxml-academic-v1", presetVersion: "academic-manuscript-v1",
  schemaVersion: "research-word-export-v1", equationPolicy: "escaped-text-placeholder-v1",
  toolchainVersion: "docx+libreoffice-v1", maxAttempts: 2
};

function canonical(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item)
      .filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, normalize(child)]));
    return item;
  };
  return JSON.stringify(normalize(value));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function identity(job: ResearchWordJobRow) {
  return { publicId: job.publicId, projectId: job.projectId, manuscriptId: job.manuscriptId,
    revisionId: job.revisionId, revisionContentHash: job.revisionContentHash, artifactId: job.artifactId,
    requestKey: job.requestKey, inputHash: job.inputHash, direction: job.direction, sourceKind: job.sourceKind,
    generatorVersion: job.generatorVersion, presetVersion: job.presetVersion, schemaVersion: job.schemaVersion,
    equationPolicy: job.equationPolicy, toolchainVersion: job.toolchainVersion, maxAttempts: job.maxAttempts,
    createdBy: job.createdBy, createdAt: job.createdAt, inputStorageKey: job.inputStorageKey,
    inputObjectSha256: job.inputObjectSha256, inputByteSize: job.inputByteSize };
}

test("Word upgrades and exhausted leases recover in a private MySQL clone", { skip: !enabled, timeout: 120_000 }, async (t) => {
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `word_upgrade_${randomUUID().replaceAll("-", "")}`;
  let root: mysql.Connection | undefined;
  let clonePool: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await clonePool?.end();
      if (root) {
        await root.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, []);
        t.diagnostic(`CLEANUP ${cloneName}: absent; base schema/data were never written`);
      }
    } finally { await root?.end(); await client.pool.end(); }
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z" });
  await root.query(`create database \`${cloneName}\``);
  for (const table of ["users", "research_projects", "project_members", "research_manuscripts",
    "manuscript_revisions", "manuscript_sections", "research_word_artifacts", "research_word_jobs",
    "research_word_artifact_versions", "audit_logs"]) {
    await root.query(`create table \`${cloneName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  clonePool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const statements: string[] = [];
  let afterQuery: ((sql: string, rows: unknown[]) => Promise<void>) | undefined;
  const record = (options: string | { sql: string }) => {
    const sql = typeof options === "string" ? options : options.sql;
    assert.doesNotMatch(sql, /\bsubject_agent_test\b/i, "Application SQL must stay in the private clone");
    statements.push(sql);
    return sql;
  };
  const poolQuery = clonePool.query.bind(clonePool);
  t.mock.method(clonePool, "query", async (options: any, values: any) => {
    const sql = record(options);
    const result = await poolQuery(options, values);
    await afterQuery?.(sql, result[0] as unknown[]);
    return result;
  });
  const acquire = clonePool.getConnection.bind(clonePool);
  const wrapped = new WeakSet<mysql.PoolConnection>();
  t.mock.method(clonePool, "getConnection", async () => {
    const connection = await acquire();
    if (!wrapped.has(connection)) {
      wrapped.add(connection);
      const query = connection.query.bind(connection);
      t.mock.method(connection, "query", async (options: any, values: any) => {
        record(options);
        return query(options, values);
      });
    }
    return connection;
  });
  for (const method of ["query", "getConnection"] as const) {
    t.mock.method(client.pool, method, clonePool[method].bind(clonePool));
  }
  t.mock.method(client.pool, "execute", () => { throw new Error("Unexpected untracked database execution"); });
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  const [selected] = await clonePool.query<mysql.RowDataPacket[]>("select database() as name");
  assert.equal(selected[0]!.name, cloneName);
  const db = drizzle(clonePool, { schema, mode: "default" });
  const store = await import("../src/lib/research-word-store.ts");
  const sectionsLib = await import("../src/lib/manuscript-sections.ts");
  const currentConfig = store.loadResearchWordConfig({});
  assert.equal(currentConfig.generatorVersion, "ooxml-academic-v2");
  for (const [key, value] of Object.entries({
    RESEARCH_WORD_GENERATOR_VERSION: currentConfig.generatorVersion, RESEARCH_WORD_PRESET_VERSION: currentConfig.presetVersion,
    RESEARCH_WORD_SCHEMA_VERSION: currentConfig.schemaVersion, RESEARCH_WORD_EQUATION_POLICY: currentConfig.equationPolicy,
    RESEARCH_WORD_TOOLCHAIN_VERSION: currentConfig.toolchainVersion, RESEARCH_WORD_MAX_ATTEMPTS: String(currentConfig.maxAttempts)
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const { researchWordArtifactsRouter } = await import("../src/api/research-word-artifacts.ts");
  const actors: number[] = [];
  for (let index = 0; index < 4; index++) {
    const [row] = await db.insert(schema.users).values({ name: "Word upgrade fixture",
      email: `word-upgrade-${index}@example.invalid`, role: index === 3 ? "admin" : "user" });
    actors.push(Number(row.insertId));
  }
  const [ownerId, viewerId, outsiderId, adminId] = actors as [number, number, number, number];
  const caller = (id: number | null, role: "user" | "admin" = "user") => researchWordArtifactsRouter.createCaller({
    user: id === null ? null : { id, name: "Word upgrade fixture", role }, authMethod: id === null ? null : "local"
  });
  const owner = caller(ownerId);
  const readJob = async (id: number) => {
    const [row] = await db.select().from(schema.researchWordJobs).where(eq(schema.researchWordJobs.id, id));
    assert.ok(row);
    return row;
  };
  const snapshot = async () => ({
    jobs: await db.select().from(schema.researchWordJobs).orderBy(schema.researchWordJobs.id),
    artifacts: await db.select().from(schema.researchWordArtifacts).orderBy(schema.researchWordArtifacts.id),
    versions: await db.select().from(schema.researchWordArtifactVersions).orderBy(schema.researchWordArtifactVersions.id),
    manuscripts: await db.select().from(schema.researchManuscripts).orderBy(schema.researchManuscripts.id),
    revisions: await db.select().from(schema.manuscriptRevisions).orderBy(schema.manuscriptRevisions.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  const noWrites = async (operation: () => Promise<unknown>) => {
    const before = await snapshot();
    const start = statements.length;
    try { await operation(); } finally {
      assert.deepEqual(statements.slice(start).filter(sql => /^(insert|update|delete|replace|truncate|alter|drop)\b/i.test(sql)), [],
        "Rejected requests must not even attempt SQL writes");
      assert.deepEqual(await snapshot(), before);
    }
  };

  async function fixture(st: TestContext) {
    const [project] = await db.insert(schema.researchProjects).values({ ownerId, title: `Upgrade ${randomUUID()}` });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values([{ projectId, userId: ownerId, role: "owner" },
      { projectId, userId: viewerId, role: "viewer" }]);
    const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: "Upgrade manuscript", createdBy: ownerId });
    const manuscriptId = Number(manuscript.insertId);
    const sections = sectionsLib.normalizeManuscriptSections([{ heading: "Body", level: 1, content: "3. item A\n4. item B" }]);
    const contentHash = sectionsLib.manuscriptContentHash(sections);
    const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
      contentHash, idempotencyKey: randomUUID(), createdBy: ownerId });
    const revisionId = Number(revision.insertId);
    await db.insert(schema.manuscriptSections).values(sections.map(section => ({ ...section, projectId, manuscriptId, revisionId })));
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, manuscriptId));
    const [artifact] = await db.insert(schema.researchWordArtifacts).values({ publicId: randomUUID(), projectId,
      manuscriptId, title: "Upgrade artifact", createdBy: ownerId });
    st.after(async () => {
      afterQuery = undefined;
      // Subtests are sequential; remove only this fixture's claimable jobs before the next one.
      await db.delete(schema.researchWordArtifactVersions).where(eq(schema.researchWordArtifactVersions.projectId, projectId));
      await db.delete(schema.researchWordJobs).where(eq(schema.researchWordJobs.projectId, projectId));
    });
    return { projectId, manuscriptId, revisionId, contentHash, artifactId: Number(artifact.insertId) };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type State = Partial<Pick<ResearchWordJobRow, "status" | "attempt" | "version" | "leaseOwner" | "leaseExpiresAt"
    | "nextAttemptAt" | "startedAt" | "completedAt" | "errorCode" | "errorMessage">>;
  let sequence = 0;
  async function seedJob(f: Fixture, config = legacyConfig, direction: "export" | "import" = "export", state: State = {}) {
    const importHash = sha256(`synthetic-import-${randomUUID()}`);
    // This is the real baseline input-hash format, including the complete old config.
    const inputHash = sha256(canonical({ schemaVersion: 1, direction, projectId: f.projectId,
      manuscriptId: f.manuscriptId, revisionId: f.revisionId, revisionContentHash: f.contentHash,
      ...(direction === "import" ? { objectSha256: importHash, byteSize: 64 } : {}), config }));
    const [created] = await db.insert(schema.researchWordJobs).values({
      publicId: randomUUID(), projectId: f.projectId, manuscriptId: f.manuscriptId, revisionId: f.revisionId,
      revisionContentHash: f.contentHash, artifactId: f.artifactId, direction,
      sourceKind: direction === "export" ? "manuscript_revision" : "uploaded_docx",
      requestKey: randomUUID(), inputHash, ...config, createdBy: ownerId,
      createdAt: new Date(Date.UTC(2020, 0, 1, 0, 0, sequence++)),
      ...(direction === "import" ? { inputStorageProvider: "local", inputStorageBucket: "research-objects",
        inputStorageKey: `sha256/${importHash.slice(0, 2)}/${importHash}`, inputObjectSha256: importHash,
        inputByteSize: 64, inputMimeType: MIME, inputFilename: "synthetic-input.docx" } : {}), ...state
    });
    return readJob(Number(created.insertId));
  }
  const claim = (direction: "export" | "import", worker: string, now = new Date()) => direction === "export"
    ? store.claimNextWordExportJob(worker, 600_000, now) : store.claimNextWordImportJob(worker, 600_000, now);
  const expired = (attempt = 1): State => ({ status: "running", attempt, leaseOwner: "previous-worker",
    leaseExpiresAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 120_000) });
  const scope = (f: Fixture) => ({ projectId: f.projectId, manuscriptId: f.manuscriptId, revisionId: f.revisionId });
  const retryInput = (job: ResearchWordJobRow) => ({ projectId: job.projectId, jobPublicId: job.publicId, expectedVersion: job.version });
  const assertTerminal = (before: ResearchWordJobRow, after: ResearchWordJobRow, code: string) => {
    assert.equal(after.status, "failed");
    assert.equal(after.errorCode, code);
    assert.equal(after.leaseOwner, null);
    assert.equal(after.leaseExpiresAt, null);
    assert.equal(after.nextAttemptAt, null);
    assert.ok(after.completedAt);
    assert.equal(after.version, before.version + 1);
    assert.equal(after.attempt, before.attempt);
    assert.deepEqual(identity(after), identity(before));
  };

  for (const state of ["queued", "expired running"] as const) {
    await t.test(`old v1 ${state} becomes terminal once and is never returned to a renderer`, async st => {
      const f = await fixture(st);
      const old = await seedJob(f, legacyConfig, "export", state === "queued" ? {} : expired());
      assert.deepEqual(await Promise.all([claim("export", "new-a"), claim("export", "new-b")]), [null, null]);
      const terminal = await readJob(old.id);
      assertTerminal(old, terminal, "word_toolchain_changed");
      assert.equal(terminal.errorMessage, UPGRADE_MESSAGE);
      assert.deepEqual((await owner.byJobId({ projectId: f.projectId, jobPublicId: old.publicId })).item.failure,
        { code: "word_toolchain_changed", message: UPGRADE_MESSAGE });
      await noWrites(async () => { assert.equal(await claim("export", "repeat"), null); });
      assert.equal((await snapshot()).versions.length, 0);
      st.diagnostic(`${state}: failed/word_toolchain_changed; unchanged inputHash and provenance; repeated claim writes=0`);
    });
  }

  for (const key of ["presetVersion", "schemaVersion", "equationPolicy"] as const) {
    await t.test(`synthetic incompatible ${key} is rejected before execution`, async st => {
      const f = await fixture(st);
      const old = await seedJob(f, { ...currentConfig, [key]: `synthetic-old-${key}` });
      assert.equal(await claim("export", "changed-contract"), null);
      assertTerminal(old, await readJob(old.id), "word_toolchain_changed");
    });
  }

  await t.test("old queued and expired jobs do not block the next current export", async st => {
    const f = await fixture(st);
    const queued = await seedJob(f);
    const running = await seedJob(f, legacyConfig, "export", expired());
    const current = await seedJob(f, currentConfig);
    assert.equal((await claim("export", "current-worker"))?.id, current.id);
    assertTerminal(queued, await readJob(queued.id), "word_toolchain_changed");
    assertTerminal(running, await readJob(running.id), "word_toolchain_changed");
    await noWrites(async () => { assert.equal(await claim("export", "repeat"), null); });
  });

  for (const direction of ["export", "import"] as const) {
    await t.test(`${direction}: exhausted expired lease retires, active last lease survives, retry resets attempts`, async st => {
      const f = await fixture(st);
      const exhausted = await seedJob(f, currentConfig, direction, expired(currentConfig.maxAttempts));
      const active = await seedJob(f, currentConfig, direction, { ...expired(currentConfig.maxAttempts),
        leaseExpiresAt: new Date(Date.now() + 600_000) });
      const next = await seedJob(f, currentConfig, direction);
      assert.equal((await claim(direction, "next-worker"))?.id, next.id);
      const failed = await readJob(exhausted.id);
      assertTerminal(exhausted, failed, "max_attempts");
      assert.deepEqual(await readJob(active.id), active);
      await noWrites(async () => { assert.equal(await claim(direction, "repeat"), null); });
      const retried = await owner.retry(retryInput(failed));
      assert.equal(retried.item.status, "queued");
      const reset = await readJob(exhausted.id);
      assert.equal(reset.attempt, 0);
      assert.equal(reset.version, failed.version + 1);
      assert.equal(reset.errorCode, null);
      assert.equal(reset.completedAt, null);
      assert.deepEqual(identity(reset), identity(exhausted));
      assert.ok(reset.nextAttemptAt);
      // DATETIME may round a retry timestamp to the next second; poll when its persisted schedule is due.
      const reclaimAt = new Date(Math.max(Date.now(), reset.nextAttemptAt.getTime()) + 1_000);
      const reclaimed = await claim(direction, "recovery-worker", reclaimAt);
      assert.equal(reclaimed?.id, exhausted.id);
      assert.equal(reclaimed?.attempt, 1);
      assert.equal(reclaimed?.leaseOwner, "recovery-worker");
      assert.deepEqual(await readJob(active.id), active);
      st.diagnostic(`${direction}: max_attempts retired; next job claimed; active lease untouched; retry attempt 0 -> claim attempt 1`);
    });
  }

  for (const mode of ["old export renewed", "exhausted export renewed", "exhausted import renewed", "old queued postponed"] as const) {
    await t.test(`stale candidate selection cannot terminate ${mode}`, async st => {
      const f = await fixture(st);
      const direction = mode.includes("import") ? "import" : "export";
      const config = mode.startsWith("old") ? legacyConfig : currentConfig;
      const postponed = mode.endsWith("postponed");
      const old = await seedJob(f, config, direction, postponed ? {} : expired(mode.startsWith("exhausted") ? config.maxAttempts : 1));
      const reached = deferred();
      const release = deferred();
      let selectedIds: number[] = [];
      afterQuery = async (sql, rows) => {
        if (/^select .* from `research_word_jobs` where .* order by /i.test(sql)) {
          afterQuery = undefined;
          selectedIds = rows.map(row => Number(Array.isArray(row) ? row[0] : (row as { id: number }).id));
          reached.resolve();
          await release.promise;
        }
      };
      const pending = claim(direction, "new-worker");
      try {
        await Promise.race([reached.promise, delay(5_000, undefined, { ref: false }).then(() => {
          throw new Error("Candidate SELECT did not reach the checkpoint");
        })]);
        assert.ok(selectedIds.includes(old.id), "The real candidate SELECT must include the row before the race");
        if (postponed) await db.update(schema.researchWordJobs).set({ nextAttemptAt: new Date(Date.now() + 600_000) })
          .where(eq(schema.researchWordJobs.id, old.id));
        else assert.equal(await store.renewWordJobLease(old.id, "previous-worker", 600_000), true);
        const updated = await readJob(old.id);
        assert.equal(updated.version, old.version, "The race must not be masked by a semantic version change");
        release.resolve();
        assert.equal(await pending, null);
        assert.deepEqual(await readJob(old.id), updated, "Eligibility must be rechecked against current SQL row values");
      } finally { afterQuery = undefined; release.resolve(); await pending; }
    });
  }

  await t.test("old export retry returns PRECONDITION_FAILED without writes; new request creates current identity", async st => {
    const f = await fixture(st);
    const old = await seedJob(f, legacyConfig, "export", { status: "failed", attempt: 2,
      errorCode: "word_internal_error", errorMessage: "Synthetic pre-upgrade failure", completedAt: new Date() });
    await noWrites(() => assert.rejects(owner.retry(retryInput(old)), { code: "PRECONDITION_FAILED", message: UPGRADE_MESSAGE }));
    assert.deepEqual((await owner.byJobId({ projectId: f.projectId, jobPublicId: old.publicId })).item.failure,
      { code: "word_toolchain_changed", message: UPGRADE_MESSAGE });
    await noWrites(() => assert.rejects(owner.createExport({ ...scope(f), requestKey: old.requestKey }), { code: "CONFLICT" }));
    const created = await owner.createExport({ ...scope(f), requestKey: randomUUID() });
    assert.equal(created.reused, false);
    assert.notEqual(created.item.publicId, old.publicId);
    assert.equal(created.item.provenance.generatorVersion, currentConfig.generatorVersion);
    const fresh = (await snapshot()).jobs.find(job => job.publicId === created.item.publicId)!;
    assert.equal(fresh.inputHash, sha256(canonical({ schemaVersion: 1, direction: "export", ...scope(f),
      revisionContentHash: f.contentHash, config: currentConfig })));
    assert.notEqual(fresh.inputHash, old.inputHash);
    assert.deepEqual(await readJob(old.id), old);
    const replay = await owner.createExport({ ...scope(f), requestKey: randomUUID() });
    assert.equal(replay.reused, true);
    assert.equal(replay.item.publicId, fresh.publicId);
    assert.equal((await claim("export", "fresh-worker"))?.id, fresh.id);
  });

  await t.test("anonymous, nonwriters, outside admin and stale expectedVersion cannot mutate old or current jobs", async st => {
    const f = await fixture(st);
    for (const config of [legacyConfig, currentConfig]) {
      const job = await seedJob(f, config, "export", { status: "failed", version: 3, errorCode: "synthetic_failure" });
      for (const [actor, code] of [[caller(null), "UNAUTHORIZED"], [caller(viewerId), "FORBIDDEN"],
        [caller(outsiderId), "NOT_FOUND"], [caller(adminId, "admin"), "NOT_FOUND"]] as const) {
        await noWrites(() => assert.rejects(actor.retry(retryInput(job)), { code }));
        await noWrites(() => assert.rejects(actor.createExport({ ...scope(f), requestKey: randomUUID() }), { code }));
      }
      await noWrites(() => assert.rejects(owner.retry({ ...retryInput(job), expectedVersion: job.version - 1 }), { code: "CONFLICT" }));
    }
  });

  function publicationInput(job: ResearchWordJobRow) {
    // Synthetic object and gate metadata test store contracts only, never real DOCX/render acceptance.
    const objectHash = sha256(`synthetic-word-package-${job.id}`);
    const gate = { status: "passed" as const, resultHash: sha256("synthetic-gate") };
    return { jobId: job.id, owner: job.leaseOwner!, expectedVersion: job.version,
      stored: { objectKey: `sha256/${objectHash.slice(0, 2)}/${objectHash}`, sha256: objectHash, byteSize: 64,
        mimeType: MIME, detectedFormat: "docx" as const, originalFilename: "synthetic-output.docx", created: false },
      manifest: { semanticContentHash: job.revisionContentHash, packageSha256: objectHash,
        generatorVersion: job.generatorVersion, styleTokenVersion: job.presetVersion,
        schemaVersion: job.schemaVersion, equationPolicy: job.equationPolicy },
      gates: { package: gate, reopen: gate, render: { ...gate, pageCount: 1, warningCount: 0 } } };
  }

  await t.test("completed old publication and its provenance stay readable and unchanged", async st => {
    const f = await fixture(st);
    const old = await seedJob(f, legacyConfig, "export", { ...expired(), leaseExpiresAt: new Date(Date.now() + 600_000) });
    const version = await store.completeWordExportJob(publicationInput(old));
    const completed = await readJob(old.id);
    assert.equal(completed.status, "completed");
    await noWrites(async () => {
      assert.equal(await claim("export", "new-worker"), null);
      await assert.rejects(owner.retry(retryInput(completed)), { code: "CONFLICT" });
      const listed = await owner.listVersions({ projectId: f.projectId, manuscriptId: f.manuscriptId });
      assert.equal(listed.items[0]!.publicId, version.publicId);
      assert.equal(listed.items[0]!.provenance.generatorVersion, legacyConfig.generatorVersion);
      assert.ok(await store.resolveAuthorizedWordDownload({ projectId: f.projectId, versionPublicId: version.publicId, userId: viewerId }));
    });
    const current = await owner.createExport({ ...scope(f), requestKey: randomUUID() });
    assert.equal(current.reused, false);
    assert.deepEqual(await readJob(old.id), completed);
    assert.deepEqual((await snapshot()).versions, [version]);
  });

  await t.test("both publication entrypoints still reject every mismatched manifest field before writes", async st => {
    const f = await fixture(st);
    const job = await seedJob(f, currentConfig, "export", { ...expired(), leaseExpiresAt: new Date(Date.now() + 600_000) });
    const input = publicationInput(job);
    for (const publish of [store.completeWordExportJob, store.reserveWordExportObject]) {
      for (const key of ["generatorVersion", "styleTokenVersion", "schemaVersion", "equationPolicy"] as const) {
        await noWrites(() => assert.rejects(publish({ ...input, manifest: { ...input.manifest, [key]: `synthetic-wrong-${key}` } }),
          { category: "invalid", message: "Word manifest 与服务端工具链契约不一致" }));
      }
    }
    const reserved = await store.reserveWordExportObject(input);
    assert.equal(reserved.status, "invalidated");
    const ready = await store.finalizeReservedWordExport({ jobId: job.id, owner: job.leaseOwner!,
      expectedVersion: job.version, versionId: reserved.id });
    assert.equal(ready.status, "ready");
    assert.equal((await readJob(job.id)).status, "completed");
  });
  assert.equal(external.mock.callCount(), 0);
  t.diagnostic(`CLONE ${cloneName}: real SQL only; old v1 inputHash uses complete legacy config; object/gate fixtures are synthetic; external requests=0`);
});
