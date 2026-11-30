import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import type { ResearchWordJobRow } from "../src/lib/research-word-store.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Word concurrency integration requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const operations = ["complete", "reserve", "finalize", "fail", "renew"] as const;
type Operation = typeof operations[number];
type Outcome = { ok: true; value: unknown } | { ok: false; category: string };

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Keep SQL/error payloads out of TAP: only domain categories and driver codes are reported.
function errorCategory(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const item = current as { category?: string; code?: string; cause?: unknown };
    if (item.category && ["stale", "forbidden", "not_found", "conflict"].includes(item.category)) return item.category;
    if (item.code && /^ER_[A-Z_]+$/.test(item.code)) return item.code;
    current = item.cause;
  }
  return "unexpected_error";
}

const settled = async (operation: () => Promise<unknown>): Promise<Outcome> => {
  try { return { ok: true, value: await operation() }; }
  catch (error) { return { ok: false, category: errorCategory(error) }; }
};

test("Word real MySQL worker/member interleavings preserve publication, leases and audit", {
  skip: !enabled, timeout: 180_000
}, async t => {
  const environment: Record<string, string> = {
    NODE_ENV: "production", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", SILICONFLOW_API_KEY: "",
    SILICONFLOW_BASE_URL: "", OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CLAUDE_API_KEY: "", DEEPSEEK_API_KEY: "",
    DEEPSEEK_BASE_URL: "", WEB_SEARCH_ENDPOINT: "", REDIS_URL: "",
    RESEARCH_WORD_GENERATOR_VERSION: "", RESEARCH_WORD_PRESET_VERSION: "", RESEARCH_WORD_SCHEMA_VERSION: "",
    RESEARCH_WORD_EQUATION_POLICY: "", RESEARCH_WORD_TOOLCHAIN_VERSION: "", RESEARCH_WORD_MAX_ATTEMPTS: "2"
  };
  environment["JWT_SECRET"] = randomUUID();
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `word_concurrency_${randomUUID().replaceAll("-", "")}`;
  let root: mysql.Connection | undefined;
  let clone: mysql.Pool | undefined;
  let releaseBarrier: (() => void) | undefined;
  t.after(async () => {
    releaseBarrier?.();
    const calls = external.mock.callCount();
    t.mock.restoreAll();
    try {
      await clone?.end();
      if (root) {
        await root.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, [], "private clone must be absent after cleanup");
        t.diagnostic("CLEANUP private clone absent; fixture residual rows 0; object writes 0; external calls 0");
      }
    } finally {
      await root?.end();
      await client.pool.end();
    }
    assert.equal(calls, 0, "no model or public HTTP calls are permitted");
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
  await root.query(`create database \`${cloneName}\``);
  const tables = ["audit_logs", "users", "research_projects", "project_members", "research_manuscripts",
    "manuscript_revisions", "manuscript_sections", "research_word_artifacts", "research_word_jobs",
    "research_word_artifact_versions", "manuscript_proposals"];
  for (const table of tables) {
    await root.query(`create table \`${cloneName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  // LIKE preserves indexes but drops FKs. Recreate the exercised tables' actual
  // constraints, including revision parent/current cycles, to retain InnoDB FK locks.
  // The empty proposal table is only a nullable Word-job FK target; no proposal operations run.
  const [foreignKeys] = await root.query<mysql.RowDataPacket[]>(
    `select k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME,
      k.REFERENCED_COLUMN_NAME, k.ORDINAL_POSITION, r.UPDATE_RULE, r.DELETE_RULE
     from information_schema.KEY_COLUMN_USAGE k
     inner join information_schema.REFERENTIAL_CONSTRAINTS r on r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      and r.CONSTRAINT_NAME = k.CONSTRAINT_NAME and r.TABLE_NAME = k.TABLE_NAME
     where k.CONSTRAINT_SCHEMA = ? and k.TABLE_NAME in (?) and k.REFERENCED_TABLE_NAME is not null
     order by k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    ["subject_agent_test", tables.filter(name => name !== "manuscript_proposals")]);
  const quote = (name: string) => {
    assert.match(name, /^[a-z0-9_]+$/);
    return `\`${name}\``;
  };
  const groups = new Map<string, mysql.RowDataPacket[]>();
  for (const row of foreignKeys) {
    assert.ok(tables.includes(row.REFERENCED_TABLE_NAME), "All tested FK targets must be private clone tables");
    const key = `${row.TABLE_NAME}:${row.CONSTRAINT_NAME}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const rows of groups.values()) {
    const row = rows[0]!;
    for (const rule of [row.UPDATE_RULE, row.DELETE_RULE]) assert.ok(["CASCADE", "RESTRICT", "NO ACTION", "SET NULL"].includes(rule));
    await root.query(`alter table ${quote(cloneName)}.${quote(row.TABLE_NAME)} add constraint ${quote(row.CONSTRAINT_NAME)}
      foreign key (${rows.map(item => quote(item.COLUMN_NAME)).join(",")})
      references ${quote(cloneName)}.${quote(row.REFERENCED_TABLE_NAME)} (${rows.map(item => quote(item.REFERENCED_COLUMN_NAME)).join(",")})
      on delete ${row.DELETE_RULE} on update ${row.UPDATE_RULE}`);
  }
  assert.ok(groups.size >= 15, "The migrated Word/manuscript graph must retain all expected foreign keys");
  t.diagnostic(`SCHEMA recreated actual foreign keys ${groups.size}; proposal target empty`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 5 });
  const context = new AsyncLocalStorage<"first" | "second">();
  let pause: { held: ReturnType<typeof latch>; resume: ReturnType<typeof latch>; captured: boolean; match: RegExp } | undefined;
  const threadIds = new Map<string, number>();
  let lockWaits = 0;
  const acquired = new WeakSet<mysql.PoolConnection>();
  const getConnection = clone.getConnection.bind(clone);
  t.mock.method(clone, "getConnection", async () => {
    const connection = await getConnection();
    if (!acquired.has(connection)) {
      acquired.add(connection);
      await connection.query("set session innodb_lock_wait_timeout = 5");
      const query = connection.query.bind(connection);
      t.mock.method(connection, "query", async (options: any, values: any) => {
        const sql = typeof options === "string" ? options : options.sql;
        assert.doesNotMatch(sql, /\bsubject_agent_test\b/i, "application SQL must stay in the private clone");
        const actor = context.getStore();
        if (actor) threadIds.set(actor, connection.threadId);
        const result = await query(options, values);
        if (actor === "first" && pause && !pause.captured && /\bfor (update|share)\b/i.test(sql) && pause.match.test(sql)) {
          pause.captured = true;
          pause.held.resolve();
          await pause.resume.promise;
        }
        return result;
      });
      t.mock.method(connection, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
    }
    return connection;
  });
  const directQuery = clone.query.bind(clone);
  t.mock.method(client.pool, "query", async (options: any, values: any) => {
    const sql = typeof options === "string" ? options : options.sql;
    assert.doesNotMatch(sql, /\bsubject_agent_test\b/i, "application SQL must stay in the private clone");
    return directQuery(options, values);
  });
  t.mock.method(client.pool, "getConnection", clone.getConnection.bind(clone));
  t.mock.method(client.pool, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
  const db = drizzle(clone, { schema, mode: "default" });
  const [selected] = await clone.query<mysql.RowDataPacket[]>("select database() as name");
  assert.equal(selected[0]!.name, cloneName);
  const store = await import("../src/lib/research-word-store.ts");
  const sectionsLib = await import("../src/lib/manuscript-sections.ts");
  const [actor] = await db.insert(schema.users).values({ name: "Word concurrency fixture",
    email: "word-concurrency@example.invalid", role: "user" });
  const userId = Number(actor.insertId);

  async function fixture(st: TestContext) {
    st.after(async () => {
      releaseBarrier?.();
      pause = undefined;
      await db.update(schema.researchManuscripts).set({ currentRevisionId: null });
      await db.update(schema.manuscriptRevisions).set({ parentRevisionId: null });
      for (const table of ["audit_logs", "research_word_artifact_versions", "research_word_jobs", "research_word_artifacts",
        "manuscript_sections", "manuscript_revisions", "research_manuscripts", "project_members", "research_projects"]) {
        await clone!.query(`delete from \`${table}\``);
        const [rows] = await clone!.query<mysql.RowDataPacket[]>(`select count(*) as n from \`${table}\``);
        assert.equal(Number(rows[0]!.n), 0, "private fixture cleanup must leave zero rows");
      }
    });
    const [project] = await db.insert(schema.researchProjects).values({ ownerId: userId, title: "Concurrency fixture" });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values({ projectId, userId, role: "owner" });
    const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: "Concurrency fixture", createdBy: userId });
    const manuscriptId = Number(manuscript.insertId);
    const sections = sectionsLib.normalizeManuscriptSections([{ heading: "Body", level: 1, content: "Synthetic concurrency content" }]);
    const contentHash = sectionsLib.manuscriptContentHash(sections);
    const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
      contentHash, idempotencyKey: randomUUID(), createdBy: userId });
    const revisionId = Number(revision.insertId);
    await db.insert(schema.manuscriptSections).values(sections.map(section => ({ ...section, projectId, manuscriptId, revisionId })));
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, manuscriptId));
    const queued = await store.createOrReuseWordExportJob({ projectId, manuscriptId, revisionId, requestKey: randomUUID(), createdBy: userId });
    const job = await store.claimNextWordExportJob("concurrency-worker", 600_000);
    assert.equal(job?.id, queued.job.id);
    assert.ok(job);
    return { projectId, manuscriptId, revisionId, contentHash, job };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function anotherJob(f: Fixture): Promise<Fixture> {
    const sections = sectionsLib.normalizeManuscriptSections([{ heading: "Second revision", level: 1, content: "Different synthetic revision" }]);
    const contentHash = sectionsLib.manuscriptContentHash(sections);
    const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId: f.projectId, manuscriptId: f.manuscriptId,
      revisionNo: 2, contentHash, idempotencyKey: randomUUID(), createdBy: userId });
    const revisionId = Number(revision.insertId);
    await db.insert(schema.manuscriptSections).values(sections.map(section => ({ ...section,
      projectId: f.projectId, manuscriptId: f.manuscriptId, revisionId })));
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, f.manuscriptId));
    const queued = await store.createOrReuseWordExportJob({ projectId: f.projectId, manuscriptId: f.manuscriptId,
      revisionId, requestKey: randomUUID(), createdBy: userId });
    const job = await store.claimNextWordExportJob("second-concurrency-worker", 600_000);
    assert.equal(job?.id, queued.job.id);
    assert.ok(job);
    assert.notEqual(job.id, f.job.id);
    assert.equal(job.artifactId, f.job.artifactId);
    return { ...f, revisionId, contentHash, job };
  }
  const readJob = async (jobId: number) => {
    const [row] = await db.select().from(schema.researchWordJobs).where(eq(schema.researchWordJobs.id, jobId));
    assert.ok(row);
    return row;
  };
  const versions = () => db.select().from(schema.researchWordArtifactVersions);
  const audits = () => db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id);
  const snapshot = async () => ({ jobs: await db.select().from(schema.researchWordJobs), versions: await versions(),
    artifacts: await db.select().from(schema.researchWordArtifacts), audits: await audits() });
  const publication = (f: Fixture, job: ResearchWordJobRow = f.job) => {
    const sha256 = hash("synthetic DOCX descriptor; no object writes or rendering claims");
    return { jobId: job.id, owner: job.leaseOwner!, expectedVersion: job.version,
      stored: { sha256, objectKey: `sha256/${sha256.slice(0, 2)}/${sha256}`, byteSize: 128,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const,
        detectedFormat: "docx" as const, originalFilename: "concurrency.docx", created: true },
      manifest: { semanticContentHash: f.contentHash, packageSha256: sha256, generatorVersion: job.generatorVersion,
        styleTokenVersion: job.presetVersion, schemaVersion: job.schemaVersion, equationPolicy: job.equationPolicy },
      gates: { package: { status: "passed" as const, resultHash: hash("package") },
        reopen: { status: "passed" as const, resultHash: hash("reopen") },
        render: { status: "passed" as const, resultHash: hash("render"), pageCount: 1, warningCount: 0 } } };
  };
  async function worker(operation: Operation, f: Fixture) {
    const input = publication(f);
    const pending = operation === "finalize" ? await store.reserveWordExportObject(input) : undefined;
    return () => {
      switch (operation) {
        case "complete": return store.completeWordExportJob(input);
        case "reserve": return store.reserveWordExportObject(input);
        case "finalize": return store.finalizeReservedWordExport({ ...input, versionId: pending!.id });
        case "fail": return store.failWordJob({ jobId: f.job.id, owner: input.owner, errorCode: "word_internal_error", retryable: false });
        case "renew": return store.renewWordJobLease(f.job.id, input.owner, 600_000);
      }
    };
  }
  const userInput = (f: Fixture, version = f.job.version) => ({ projectId: f.projectId,
    jobId: f.job.id, expectedVersion: version, requestedBy: userId });

  async function interleave(first: () => Promise<unknown>, second: () => Promise<unknown>, match = /./) {
    threadIds.clear();
    pause = { held: latch(), resume: latch(), captured: false, match };
    const barrier = pause;
    releaseBarrier = barrier.resume.resolve;
    let secondDone = false;
    let secondResult: Promise<Outcome> | undefined;
    const firstResult = context.run("first", () => settled(first));
    try {
      await bounded(barrier.held.promise, "First real locking query did not reach the barrier");
      secondResult = context.run("second", () => settled(second)).then(result => { secondDone = true; return result; });
      const deadline = Date.now() + 3_000;
      let observed = false;
      while (Date.now() < deadline) {
        const [rows] = await root!.query<mysql.RowDataPacket[]>(
          `select w.REQUESTING_THREAD_ID from performance_schema.data_lock_waits w
           inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
           inner join performance_schema.threads r on r.THREAD_ID = w.REQUESTING_THREAD_ID
           where b.PROCESSLIST_ID = ? and r.PROCESSLIST_ID = ?`,
          [threadIds.get("first") ?? -1, threadIds.get("second") ?? -1]);
        if (rows.length) { observed = true; break; }
        assert.equal(secondDone, false, "Competing store operation must enter a real InnoDB lock wait");
        await delay(10);
      }
      assert.equal(observed, true, "Expected an actual two-connection MySQL lock wait before releasing the barrier");
      assert.notEqual(threadIds.get("first"), threadIds.get("second"));
      lockWaits += 1;
      barrier.resume.resolve();
      const one = await bounded(firstResult, "First transaction did not finish", 8_000);
      const two = await bounded(secondResult, "Second transaction did not finish", 8_000);
      return [one, two] as const;
    } finally {
      barrier.resume.resolve();
      await firstResult;
      await secondResult;
      pause = undefined;
      releaseBarrier = undefined;
    }
  }
  function controlled(outcome: Outcome) {
    if (outcome.ok === false) assert.equal(outcome.category, "stale", "Only a controlled stale CAS is allowed; SQL deadlock/timeout is a regression");
  }
  async function consistent(f: Fixture) {
    const job = await readJob(f.job.id);
    const rows = await versions();
    const events = await audits();
    const eventNames = events.map(row => row.action);
    assert.equal(eventNames.filter(name => name === "research_word.export_requested").length, 1);
    for (const action of ["completed", "cancelled", "failed", "retried"]) {
      assert.ok(eventNames.filter(name => name === `research_word.export_${action}`).length <= 1,
        "One accepted transition must never be double audited");
    }
    assert.ok(rows.length <= 1, "One job must never produce duplicate versions");
    const ready = rows.filter(row => row.status === "ready");
    assert.equal(ready.length, job.status === "completed" ? 1 : 0);
    assert.equal(eventNames.filter(name => name === "research_word.export_completed").length, ready.length);
    assert.equal(eventNames.filter(name => name === "research_word.export_cancelled").length, job.status === "cancelled" ? 1 : 0);
    for (const row of events) {
      assert.equal(row.targetId, String(job.id));
      assert.equal(row.targetType, "research_word_job");
      assert.equal((row.afterValue as { projectId: number }).projectId, f.projectId);
    }
    if (["completed", "failed", "cancelled"].includes(job.status)) {
      assert.equal(job.leaseOwner, null);
      assert.equal(job.leaseExpiresAt, null);
    }
    return { job, rows, eventNames };
  }

  for (const operation of operations) {
    for (const command of ["cancel", "retry"] as const) {
      for (const order of ["worker-first", "member-first"] as const) {
        await t.test(`${operation} / ${command} / ${order}: real row wait, no deadlock, unique terminal/version/audit`, async st => {
          const f = await fixture(st);
          const work = await worker(operation, f);
          const member = () => command === "cancel" ? store.cancelWordJob(userInput(f)) : store.retryWordJob(userInput(f));
          const results = order === "worker-first" ? await interleave(work, member) : await interleave(member, work);
          results.forEach(controlled);
          const [workResult, memberResult] = order === "worker-first" ? results : [results[1], results[0]];
          const cancelled = command === "cancel" && memberResult.ok && memberResult.value === true;
          const { job, rows, eventNames } = await consistent(f);
          if (command === "retry") assert.deepEqual(memberResult, { ok: true, value: false }, "A running job cannot be manually retried");
          if (cancelled) {
            assert.equal(job.status, "cancelled");
            assert.equal(job.version, f.job.version + 1);
            if (order === "member-first") {
              if (operation === "renew") assert.deepEqual(workResult, { ok: true, value: false });
              else if (operation === "fail") assert.deepEqual(workResult, { ok: true, value: "lease_lost" });
              else assert.deepEqual(workResult, { ok: false, category: "stale" });
            }
          } else {
            assert.equal(workResult.ok, true, "The worker must finish when no cancel committed first");
            assert.equal(job.status, operation === "complete" || operation === "finalize" ? "completed" : operation === "fail" ? "failed" : "running");
            assert.equal(job.version, f.job.version + (["complete", "finalize", "fail"].includes(operation) ? 1 : 0));
          }
          if (operation === "reserve" && !cancelled) {
            assert.equal(rows[0]?.invalidationReason, "object_publication_pending");
            assert.equal(eventNames.length, 1, "Reservation must not falsely audit completion");
          }
          if (operation === "fail" && !cancelled) {
            assert.equal(eventNames.filter(name => name === "research_word.export_failed").length, 1);
            const failed = await readJob(f.job.id);
            assert.equal(await store.retryWordJob(userInput(f, failed.version)), true);
            assert.equal(await store.retryWordJob(userInput(f, failed.version)), false);
            const retry = await readJob(f.job.id);
            assert.equal(retry.status, "queued");
            assert.equal(retry.attempt, 0);
            const retried = (await audits()).filter(row => row.action === "research_word.export_retried");
            assert.equal(retried.length, 1);
            assert.equal((retried[0]!.afterValue as { attempt: number }).attempt, 0);
          }
        });
      }
    }
  }

  // Pause on the project lock in both source versions so the schedule also works
  // when the baseline takes an earlier job lock. Both job operations remain real SQL.
  const projectLock = /from `research_projects`/i;
  for (const firstOperation of ["complete", "reserve"] as const) {
    for (const secondOperation of ["complete", "reserve"] as const) {
      await t.test(`same artifact, distinct jobs: ${firstOperation}/${secondOperation} allocate versions 1 and 2 from current reads`, async st => {
        const first = await fixture(st);
        const second = await anotherJob(first);
        const results = await interleave(await worker(firstOperation, first), await worker(secondOperation, second), projectLock);
        for (const result of results) {
          controlled(result);
          assert.equal(result.ok, true, "Distinct jobs must both publish/reserve successfully after serialization");
        }
        const rows = (await versions()).sort((left, right) => left.versionNo - right.versionNo);
        assert.deepEqual(rows.map(row => row.versionNo), [1, 2]);
        assert.deepEqual(rows.map(row => row.exportJobId), [first.job.id, second.job.id]);
        assert.deepEqual(rows.map(row => row.status), [firstOperation, secondOperation].map(value => value === "complete" ? "ready" : "invalidated"));
        const events = await audits();
        for (const [f, operation] of [[first, firstOperation], [second, secondOperation]] as const) {
          const jobEvents = events.filter(event => event.targetId === String(f.job.id));
          assert.equal(jobEvents.filter(event => event.action === "research_word.export_requested").length, 1);
          assert.equal(jobEvents.filter(event => event.action === "research_word.export_completed").length, operation === "complete" ? 1 : 0);
        }
        for (const [f, operation] of [[first, firstOperation], [second, secondOperation]] as const) {
          if (operation === "reserve") {
            const pending = rows.find(row => row.exportJobId === f.job.id)!;
            const input = publication(f);
            await store.finalizeReservedWordExport({ ...input, versionId: pending.id });
            await assert.rejects(store.finalizeReservedWordExport({ ...input, versionId: pending.id }), { category: "stale" });
          }
        }
        assert.deepEqual((await versions()).map(row => row.versionNo).sort(), [1, 2]);
        assert.equal((await versions()).filter(row => row.status === "ready").length, 2);
        for (const f of [first, second]) {
          assert.equal((await readJob(f.job.id)).status, "completed");
          assert.equal((await audits()).filter(row => row.targetId === String(f.job.id) && row.action === "research_word.export_completed").length, 1);
        }
      });
    }
  }

  await t.test("download audit and second publication serialize on project without artifact/project lock inversion", async st => {
    const first = await fixture(st);
    const ready = await store.completeWordExportJob(publication(first));
    const second = await anotherJob(first);
    const request = { projectId: first.projectId, versionPublicId: ready.publicId, userId };
    const expected = await store.resolveAuthorizedWordDownload(request);
    assert.ok(expected);
    const results = await interleave(await worker("complete", second), () => store.auditAuthorizedWordDownload({
      ...request, expected, actor: { id: userId, name: "Word concurrency fixture", role: "user" }
    }), projectLock);
    for (const result of results) {
      controlled(result);
      assert.equal(result.ok, true);
    }
    assert.deepEqual(results[1], { ok: true, value: true });
    assert.deepEqual((await versions()).map(row => row.versionNo).sort(), [1, 2]);
    assert.equal((await readJob(second.job.id)).status, "completed");
    const events = await audits();
    assert.equal(events.filter(row => row.action === "research_word.download" && row.targetId === ready.publicId).length, 1);
    assert.equal(events.filter(row => row.action === "research_word.export_completed").length, 2);
  });

  for (const guard of ["revoked", "project-archived", "manuscript-archived", "replaced-owner"] as const) {
    for (const operation of operations) {
      await t.test(`${guard} rejects ${operation} without version or audit mutation`, async st => {
        const f = await fixture(st);
        const work = await worker(operation, f);
        if (guard === "revoked") await db.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, userId)));
        if (guard === "project-archived") await db.update(schema.researchProjects).set({ status: "archived" }).where(eq(schema.researchProjects.id, f.projectId));
        if (guard === "manuscript-archived") await db.update(schema.researchManuscripts).set({ status: "archived", archivedAt: new Date() }).where(eq(schema.researchManuscripts.id, f.manuscriptId));
        if (guard === "replaced-owner") await db.update(schema.researchWordJobs).set({ leaseOwner: "replacement-worker", version: f.job.version + 1 }).where(eq(schema.researchWordJobs.id, f.job.id));
        const before = await snapshot();
        const outcome = await settled(work);
        if (operation === "renew") assert.deepEqual(outcome, { ok: true, value: false });
        else if (operation === "fail") assert.deepEqual(outcome, { ok: true, value: "lease_lost" });
        else assert.deepEqual(outcome, { ok: false, category: "stale" });
        assert.deepEqual(await snapshot(), before, "Rejected stale/unauthorized worker cannot mutate persistent state");
      });
    }
  }

  for (const change of ["revoke", "archive-project", "archive-manuscript"] as const) {
    for (const operation of operations) {
      await t.test(`${change} commits while ${operation} waits: locking recheck rejects a stale initial snapshot`, async st => {
        const f = await fixture(st);
        const work = await worker(operation, f);
        const before = await snapshot();
        const mutate = () => db.transaction(async tx => {
          await tx.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
            .where(eq(schema.researchProjects.id, f.projectId)).for("update");
          if (change === "revoke") await tx.delete(schema.projectMembers).where(and(
            eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, userId)));
          if (change === "archive-project") await tx.update(schema.researchProjects).set({ status: "archived" })
            .where(eq(schema.researchProjects.id, f.projectId));
          if (change === "archive-manuscript") await tx.update(schema.researchManuscripts).set({ status: "archived", archivedAt: new Date() })
            .where(eq(schema.researchManuscripts.id, f.manuscriptId));
          return true;
        });
        const [mutation, outcome] = await interleave(mutate, work);
        assert.deepEqual(mutation, { ok: true, value: true });
        controlled(outcome);
        if (operation === "renew") assert.deepEqual(outcome, { ok: true, value: false });
        else if (operation === "fail") assert.deepEqual(outcome, { ok: true, value: "lease_lost" });
        else assert.deepEqual(outcome, { ok: false, category: "stale" });
        assert.deepEqual(await snapshot(), before, "The current locking read must not authorize a pre-revocation snapshot");
      });
    }
  }

  for (const operation of operations) {
    await t.test(`real expired-lease reclaim rejects old worker ${operation} and preserves successor ownership`, async st => {
      const f = await fixture(st);
      const work = await worker(operation, f);
      await db.update(schema.researchWordJobs).set({ leaseExpiresAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.researchWordJobs.id, f.job.id));
      const successor = await store.claimNextWordExportJob("successor-worker", 600_000);
      assert.equal(successor?.id, f.job.id);
      assert.equal(successor?.leaseOwner, "successor-worker");
      assert.equal(successor?.version, f.job.version + 1);
      assert.equal(successor?.attempt, f.job.attempt + 1);
      const before = await snapshot();
      const outcome = await settled(work);
      if (operation === "renew") assert.deepEqual(outcome, { ok: true, value: false });
      else if (operation === "fail") assert.deepEqual(outcome, { ok: true, value: "lease_lost" });
      else assert.deepEqual(outcome, { ok: false, category: "stale" });
      assert.deepEqual(await snapshot(), before, "Replaced workers cannot alter the successor's state");
      await assert.rejects(store.loadWordExportPayload(f.job.id, f.job.leaseOwner!), { category: "stale" });
      assert.equal(await store.renewWordJobLease(f.job.id, "successor-worker", 600_000), true);
      assert.equal((await readJob(f.job.id)).version, successor!.version, "Renewal must preserve the successor's semantic CAS");
    });
  }

  // Wall-clock expiry permits reclaim; whether the still-current owner may finish
  // before reclaim is a separate policy. Record it without inventing a rejection contract.
  for (const operation of operations) {
    await t.test(`expired but unreclaimed lease: observe ${operation} and verify resulting consistency`, async st => {
      const f = await fixture(st);
      const work = await worker(operation, f);
      await db.update(schema.researchWordJobs).set({ leaseExpiresAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.researchWordJobs.id, f.job.id));
      const before = await snapshot();
      const outcome = await settled(work);
      controlled(outcome);
      const refused = outcome.ok === false || outcome.value === false || outcome.value === "lease_lost";
      if (refused) assert.deepEqual(await snapshot(), before);
      else await consistent(f);
      st.diagnostic(`LEASE_POLICY ${operation} ${refused ? "rejected" : "accepted"} before reclaim; observation only`);
    });
  }
  t.diagnostic(`BARRIERS verified real MySQL two-connection lock waits ${lockWaits}`);
});
