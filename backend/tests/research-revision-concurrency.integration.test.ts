import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import * as orm from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { createResearchRevisionFixture } from "./fixtures/research-revision-test-fixture.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Revision concurrency requires the isolated 127.0.0.1:3307 DATABASE_URL");
}
type Actor = "user" | "worker" | "worker2";
type Outcome = { ok: true; value: any } | { ok: false; code: string };
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 8_000);
    })]);
  } finally { clearTimeout(timer); }
}
function errorCode(error: unknown): string {
  let current = error;
  for (let i = 0; i < 8 && current && typeof current === "object"; i += 1) {
    const item = current as { code?: string; category?: string; cause?: unknown };
    if (item.code || item.category) return item.code ?? item.category!;
    current = item.cause;
  }
  return "UNKNOWN_ERROR";
}
async function settled(operation: () => Promise<unknown>): Promise<Outcome> {
  try { return { ok: true, value: await operation() }; }
  catch (error) { return { ok: false, code: errorCode(error) }; }
}

test("Revision worker and user operations serialize under real MySQL locks", { skip: !enabled, timeout: 180_000 }, async t => {
  const sourcePaths = [
    "../src/lib/research-revision-store.ts", "../src/api/research-revisions.ts",
    "../src/api/research-projects.ts", "../src/lib/research-project-access.ts",
    "../src/lib/research-revision-contract.ts", "./fixtures/research-revision-test-fixture.ts",
    "./research-revision-concurrency.integration.test.ts"
  ];
  async function fingerprints() {
    const values: Record<string, string> = {};
    for (const path of sourcePaths) {
      values[path] = createHash("sha256").update(await readFile(new URL(path, import.meta.url))).digest("hex");
    }
    return values;
  }
  const initialSources = await fingerprints();
  t.diagnostic(`SOURCE_START ${JSON.stringify(initialSources)}`);
  const environment: Record<string, string> = {
    NODE_ENV: "production", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "",
    OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CLAUDE_API_KEY: "", CLAUDE_BASE_URL: "", DEEPSEEK_BASE_URL: "",
    RESEARCH_REVISION_GENERATOR_MODEL_ID: "deepseek-v4-flash",
    RESEARCH_REVISION_REVIEWER_MODEL_ID: "deepseek-v4-flash-thinking",
    WEB_SEARCH_ENDPOINT: "", WEB_SEARCH_API_KEY: "", REDIS_URL: "", CROSSREF_CONTACT_EMAIL: ""
  };
  environment["JWT_SECRET"] = randomUUID();
  environment["DEEPSEEK_API_KEY"] = randomUUID();
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let networkCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    networkCalls += 1; throw new Error("All HTTP and model calls forbidden in revision concurrency tests");
  });
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `revision_concurrency_${randomUUID().replaceAll("-", "")}`;
  let root: mysql.Connection | undefined;
  let clone: mysql.Pool | undefined;
  let release: (() => void) | undefined;
  t.after(async () => {
    release?.(); t.mock.restoreAll();
    try {
      await clone?.end();
      if (root) {
        await root.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, []);
      }
    } finally { await root?.end(); await client.pool.end(); }
    const finalSources = await fingerprints();
    t.diagnostic(`SOURCE_END ${JSON.stringify(finalSources)}`);
    assert.deepEqual(finalSources, initialSources, "Source must not change during this process");
    assert.equal(networkCalls, 0);
    t.diagnostic("CLEANUP private clone absent; actual HTTP/model calls 0; object writes 0");
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
  await root.query(`create database \`${cloneName}\``);
  const tables = new Set([
    "users", "audit_logs", "research_projects", "project_members", "research_corpora",
    "research_sources", "source_snapshots", "research_source_objects", "research_parser_versions",
    "research_corpus_sources", "research_corpus_source_heads", "research_ingestion_jobs", "research_source_chunks",
    "research_manuscripts", "manuscript_revisions", "manuscript_sections", "research_claims", "claim_evidence", "evidence_regions",
    "research_revision_jobs", "research_revision_patch_sets", "research_revision_patch_items",
    "research_revision_patch_evidence", "research_revision_findings", "research_revision_patch_decisions",
    "manuscript_proposals", "manuscript_proposal_sections", "agent_runs", "agent_run_research_bindings"
  ]);
  const [foreignKeys] = await root.query<mysql.RowDataPacket[]>(
    `select k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME,
      k.REFERENCED_COLUMN_NAME, k.ORDINAL_POSITION, r.UPDATE_RULE, r.DELETE_RULE
     from information_schema.KEY_COLUMN_USAGE k
     inner join information_schema.REFERENTIAL_CONSTRAINTS r on r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      and r.CONSTRAINT_NAME = k.CONSTRAINT_NAME and r.TABLE_NAME = k.TABLE_NAME
     where k.CONSTRAINT_SCHEMA = ? and k.REFERENCED_TABLE_NAME is not null
     order by k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, ["subject_agent_test"]);
  for (const table of tables) {
    for (const row of foreignKeys) if (row.TABLE_NAME === table) tables.add(row.REFERENCED_TABLE_NAME);
  }
  const quote = (value: string) => { assert.match(value, /^[a-z0-9_]+$/); return `\`${value}\``; };
  for (const table of tables) await root.query(`create table ${quote(cloneName)}.${quote(table)} like subject_agent_test.${quote(table)}`);
  // LIKE omits foreign keys; restore all actual migration constraints and their transitive references.
  const groups = new Map<string, mysql.RowDataPacket[]>();
  for (const row of foreignKeys.filter(item => tables.has(item.TABLE_NAME))) {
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
  const [restored] = await root.query<mysql.RowDataPacket[]>("select CONSTRAINT_NAME from information_schema.REFERENTIAL_CONSTRAINTS where CONSTRAINT_SCHEMA = ?", [cloneName]);
  assert.equal(restored.length, groups.size);
  assert.ok(groups.size > 0);
  t.diagnostic(`SCHEMA private tables ${tables.size}; actual foreign keys ${groups.size}; FK checks never disabled`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const actors = new AsyncLocalStorage<Actor>();
  type QueryEvent = { sql: string; actor?: Actor };
  let afterQuery: ((event: QueryEvent) => Promise<void>) | undefined;
  const threads = new Map<Actor, number>();
  const driverErrors: { actor?: Actor; code: string }[] = [];
  const lockSequence: { actor?: Actor; table: string }[] = [];
  let injectUnexpectedSqlError = false;
  let injectedSqlErrors = 0;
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
        assert.doesNotMatch(sql, /\bsubject_agent_test\b/i);
        const actor = actors.getStore();
        if (actor) threads.set(actor, connection.threadId);
        let result;
        try {
          if (injectUnexpectedSqlError && /(?:from|join) `project_members`.*for update/i.test(sql)) {
            injectUnexpectedSqlError = false; injectedSqlErrors += 1;
            // An actual MySQL error at the authorization query must roll back, not invalidate lineage.
            await query("select q59_missing_column from `research_projects` limit 1");
          }
          result = await query(options, values);
        }
        catch (error) { driverErrors.push({ actor, code: errorCode(error) }); throw error; }
        if (/for update/i.test(sql) && Array.isArray(result[0]) && result[0].length > 0) {
          lockSequence.push({ actor, table: /from `([^`]+)`/i.exec(sql)?.[1] ?? "unknown" });
        }
        await afterQuery?.({ sql, actor });
        return result;
      });
      t.mock.method(connection, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
    }
    return connection;
  });
  const directQuery = clone.query.bind(clone);
  t.mock.method(client.pool, "query", async (options: any, values: any) => {
    const sql = typeof options === "string" ? options : options.sql;
    assert.doesNotMatch(sql, /\bsubject_agent_test\b/i);
    return directQuery(options, values);
  });
  t.mock.method(client.pool, "getConnection", clone.getConnection.bind(clone));
  t.mock.method(client.pool, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
  const db = drizzle(clone, { schema, mode: "default" });
  const { appRouter } = await import("../src/api/root.ts");
  const store = await import("../src/lib/research-revision-store.ts");
  const contract = await import("../src/lib/research-revision-contract.ts");
  const userIds: number[] = [];
  for (const name of ["owner", "editor"]) {
    const [row] = await db.insert(schema.users).values({ name: `Revision ${name}`, email: `revision-${name}@example.invalid`, role: "user" });
    userIds.push(Number(row.insertId));
  }
  const [ownerId, editorId] = userIds as [number, number];
  const editor = appRouter.createCaller({ user: { id: editorId, name: "Synthetic revision editor", role: "user" },
    authMethod: "local", requestId: randomUUID() });
  async function fixture(phase: "queued" | "generate" | "review" | "decide") {
    const f = await createResearchRevisionFixture({ appRouter, db, schema, drizzle: orm, ownerId, label: "Concurrent", marker: randomUUID() });
    const [member] = await db.insert(schema.projectMembers).values({ projectId: f.project.id, userId: editorId, role: "editor" });
    const processing = await editor.researchRevisions.processing({ projectId: f.project.id });
    assert.equal(processing.enabled, true);
    const created = await editor.researchRevisions.create({ projectId: f.project.id, manuscriptId: f.manuscriptId,
      baseRevisionId: f.revisionId, targetSectionId: f.sectionId, evidenceIds: [f.evidenceId],
      objective: "Correct sample count against authorized evidence", requestKey: randomUUID(),
      confirmExternalProcessing: true, confirmedGeneratorModelAlias: processing.generatorModelAlias!,
      confirmedReviewerModelAlias: processing.reviewerModelAlias! });
    const leaseOwner = randomUUID();
    const queued = await store.findResearchRevisionJob(f.project.id, created.job.id);
    assert.ok(queued);
    await store.loadResearchRevisionJobInput(queued);
    // MySQL TIMESTAMP rounds nextAttemptAt to seconds; respect the real queue clock.
    if (queued.nextAttemptAt && queued.nextAttemptAt.getTime() > Date.now()) {
      await delay(queued.nextAttemptAt.getTime() - Date.now() + 5);
    }
    const claimed = phase === "queued" ? queued : await store.claimNextResearchRevisionJob(leaseOwner);
    assert.ok(claimed); assert.equal(claimed.publicId, created.job.id);
    const loaded = await store.loadResearchRevisionJobInput(claimed);
    const start = loaded.baseSection.content.indexOf("十个");
    assert.ok(start >= 0);
    const evidenceKeys = loaded.evidence.map(item => item.evidenceKey);
    const patchSet = contract.materializeResearchRevisionPatchSet({ baseSection: loaded.baseSection, allowedEvidenceKeys: evidenceKeys,
      output: { summary: "Synthetic correction", patches: [{ sectionKey: loaded.baseSection.sectionKey,
        start, end: start + 2, before: "十个", replacement: "十二个", intent: "factual",
        rationale: "Synthetic full-text evidence", evidenceKeys }] } });
    const review = contract.materializeResearchRevisionReview({ patchSet, allowedEvidenceKeys: evidenceKeys,
      output: { overall: "approve", summary: "Synthetic review", findings: [],
        patchReviews: [{ patchKey: patchSet.patches[0]!.patchKey, recommendation: "accept", reason: "Evidence matches", evidenceKeys }] } });
    const complete = () => store.completeResearchRevisionReview({ jobId: claimed.id, owner: leaseOwner, patchSet, review,
      generatorUsage: { inputTokens: 20, outputTokens: 10, costMicros: 30 },
      reviewerUsage: { inputTokens: 30, outputTokens: 10, costMicros: 40 } });
    if (phase === "review" || phase === "decide") assert.equal(await store.beginResearchRevisionReview({ jobId: claimed.id, owner: leaseOwner }), true);
    if (phase === "decide") assert.equal(await complete(), true);
    const job = await store.findResearchRevisionJob(f.project.id, claimed.publicId);
    assert.ok(job);
    return { ...f, memberId: Number(member.insertId), job, leaseOwner, complete };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const loadJob = (f: Fixture) => store.findResearchRevisionJob(f.project.id, f.job.publicId);
  const cancel = (f: Fixture) => store.cancelResearchRevisionJob({ projectId: f.project.id, publicId: f.job.publicId,
    actorId: ownerId, expectedVersion: f.job.version });
  const downgrade = (f: Fixture) => f.owner.researchProjects.members.updateRole({
    projectId: f.project.id, memberId: f.memberId, role: "viewer" });

  let lockWaits = 0;
  let races = 0;
  async function interleave(firstActor: Actor, first: () => Promise<unknown>, second: () => Promise<unknown>,
    options: { allowSkipLocked?: boolean; secondActor?: Actor } = {}) {
    threads.clear(); driverErrors.length = 0; lockSequence.length = 0;
    const secondActor = options.secondActor ?? (firstActor === "user" ? "worker" : "user");
    const held = latch(); const resume = latch(); release = resume.resolve;
    afterQuery = async event => {
      if (event.actor !== firstActor || !/from `research_projects`.*for update/i.test(event.sql)) return;
      afterQuery = undefined; held.resolve(); await resume.promise;
    };
    const firstResult = actors.run(firstActor, () => settled(first));
    let secondResult: Promise<Outcome> | undefined; let secondDone = false;
    try {
      await bounded(held.promise, "First transaction never locked the project");
      const [heldLocks] = await root!.query<mysql.RowDataPacket[]>(
        `select l.OBJECT_NAME from performance_schema.data_locks l
         inner join performance_schema.threads t on t.THREAD_ID = l.THREAD_ID
         where t.PROCESSLIST_ID = ? and l.OBJECT_SCHEMA = ? and l.OBJECT_NAME = 'research_projects'
           and l.LOCK_TYPE = 'RECORD' and l.LOCK_STATUS = 'GRANTED' and l.LOCK_MODE like 'X%'`,
        [threads.get(firstActor), cloneName]);
      assert.ok(heldLocks.length, "The first operation must hold an actual project record lock");
      secondResult = actors.run(secondActor, () => settled(second)).then(value => { secondDone = true; return value; });
      let observed: mysql.RowDataPacket | undefined;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [rows] = await root!.query<mysql.RowDataPacket[]>(
          `select l.OBJECT_NAME as table_name, l.INDEX_NAME as index_name, l.LOCK_MODE as lock_mode
           from performance_schema.data_lock_waits w
           inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
           inner join performance_schema.threads r on r.THREAD_ID = w.REQUESTING_THREAD_ID
           inner join performance_schema.data_locks l on l.ENGINE = w.ENGINE and l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
           where b.PROCESSLIST_ID = ? and r.PROCESSLIST_ID = ? and l.OBJECT_SCHEMA = ?`,
          [threads.get(firstActor) ?? -1, threads.get(secondActor) ?? -1, cloneName]);
        if (rows.length) { observed = rows[0]; break; }
        if (secondDone && options.allowSkipLocked) {
          assert.deepEqual(await secondResult, { ok: true, value: null }, "SKIP LOCKED must leave the held candidate alone");
          break;
        }
        assert.equal(secondDone, false, "Second transaction must contend on the held project/member lock");
        await delay(10);
      }
      assert.ok(observed || (options.allowSkipLocked && secondDone), "Expected actual contention or a nonblocking SKIP LOCKED result");
      assert.notEqual(threads.get(firstActor), threads.get(secondActor));
      if (observed) lockWaits += 1;
      races += 1;
      const beforeReleaseLocks = [...lockSequence];
      resume.resolve();
      const results = [await bounded(firstResult, "First operation did not settle"), await bounded(secondResult, "Second operation did not settle")] as const;
      return { results, driverErrors: [...driverErrors], wait: observed ?? { skippedLocked: true }, beforeReleaseLocks };
    } finally {
      resume.resolve(); afterQuery = undefined;
      await firstResult; if (secondResult) await secondResult;
    }
  }

  for (const phase of ["queued", "generate", "review", "decide"] as const) {
    await t.test(`cancel holding project vs ${phase === "queued" ? "claimNext" : phase === "generate" ? "beginReview" : phase === "review" ? "completeReview" : "read refresh"}`, async st => {
      const f = await fixture(phase);
      const worker = phase === "queued" ? () => store.claimNextResearchRevisionJob(f.leaseOwner)
        : phase === "generate" ? () => store.beginResearchRevisionReview({ jobId: f.job.id, owner: f.leaseOwner })
        : phase === "review" ? f.complete : () => store.refreshResearchRevisionJobCurrent(f.job);
      const race = await interleave("user", () => cancel(f), worker, { allowSkipLocked: phase === "queued" });
      const final = await loadJob(f);
      const result = await store.loadResearchRevisionResult(f.job.id);
      st.diagnostic(`OBSERVED ${JSON.stringify({ ...race, results: race.results.map(row => row.ok ? { ok: true, value: row.value === null || typeof row.value === "boolean" ? row.value : "DTO" } : row), status: final?.status, phase: final?.phase })}`);
      assert.deepEqual(race.driverErrors, [], "Neither side may deadlock, including swallowed SQL errors");
      assert.deepEqual(race.results[0], { ok: true, value: true });
      assert.equal(race.results[1].ok, true);
      if (phase !== "decide") assert.deepEqual(race.results[1], { ok: true, value: phase === "queued" ? null : false }, "Cancelled worker cannot advance");
      else if (race.results[1].ok) assert.equal(race.results[1].value.job.status, "cancelled", "Refresh must return the locked terminal state");
      assert.equal(final?.status, "cancelled");
      assert.equal(final?.errorCategory, "user_cancelled");
      assert.equal(final?.version, f.job.version + 1);
      assert.equal(result, null, "Cancellation must hide derived patch content");
      const sets = await db.select().from(schema.researchRevisionPatchSets).where(eq(schema.researchRevisionPatchSets.jobId, f.job.id));
      assert.equal(sets.length, phase === "decide" ? 1 : 0);
      if (phase === "decide") assert.equal(sets[0]!.invalidationReason, "user_cancelled");
    });
  }

  await t.test("two workers claim one eligible job once without blocking on the held candidate", async st => {
    const f = await fixture("queued");
    const otherOwner = randomUUID();
    const race = await interleave("worker", () => store.claimNextResearchRevisionJob(f.leaseOwner),
      () => store.claimNextResearchRevisionJob(otherOwner), { allowSkipLocked: true, secondActor: "worker2" });
    const final = await loadJob(f);
    st.diagnostic(`OBSERVED ${JSON.stringify({ ...race, results: race.results.map(row => row.ok ? { ok: true, value: row.value ? "CLAIMED" : null } : row), status: final?.status })}`);
    assert.deepEqual(race.driverErrors, []);
    assert.equal(race.results[0].ok, true);
    if (race.results[0].ok) assert.equal(race.results[0].value.publicId, f.job.publicId);
    assert.deepEqual(race.results[1], { ok: true, value: null });
    assert.deepEqual(race.wait, { skippedLocked: true }, "A second claimant must not wait on a locked candidate");
    assert.equal(final?.status, "running"); assert.equal(final?.leaseOwner, f.leaseOwner);
    assert.equal(final?.attempt, 1); assert.equal(final?.version, f.job.version + 1);
    assert.equal(await store.cancelResearchRevisionJob({ projectId: f.project.id, publicId: f.job.publicId,
      actorId: ownerId, expectedVersion: final!.version }), true);
  });

  for (const phase of ["generate", "review"] as const) {
    for (const first of ["user", "worker"] as const) {
      await t.test(`${phase}: ${first} wins member downgrade vs worker`, async st => {
        const f = await fixture(phase);
        const worker = phase === "generate" ? () => store.beginResearchRevisionReview({ jobId: f.job.id, owner: f.leaseOwner }) : f.complete;
        const race = first === "user" ? await interleave(first, () => downgrade(f), worker)
          : await interleave(first, worker, () => downgrade(f));
        const final = await loadJob(f);
        const [member] = await db.select().from(schema.projectMembers).where(and(
          eq(schema.projectMembers.projectId, f.project.id), eq(schema.projectMembers.userId, editorId)));
        st.diagnostic(`OBSERVED ${JSON.stringify({ ...race, results: race.results.map(row => row.ok ? { ok: true, value: typeof row.value === "boolean" ? row.value : "DTO" } : row), status: final?.status, role: member?.role })}`);
        assert.deepEqual(race.driverErrors, [], "Role changes must not deadlock with worker authorization");
        assert.equal(race.results[0].ok, true); assert.equal(race.results[1].ok, true);
        const workerResult = race.results[first === "worker" ? 0 : 1];
        assert.deepEqual(workerResult, { ok: true, value: first === "worker" });
        assert.equal(member?.role, "viewer");
        assert.ok(final);
        if (first === "user") {
          assert.equal(final.status, "stale"); assert.equal(final.errorCategory, "lineage_invalid");
          assert.equal(final.version, f.job.version + 1);
          assert.equal(await store.loadResearchRevisionResult(f.job.id), null);
        } else {
          assert.equal(final.status, phase === "review" ? "waiting_for_decision" : "running");
          assert.equal(final.phase, phase === "review" ? "decide" : "review");
          if (phase === "review") {
            const refreshed = await store.refreshResearchRevisionJobCurrent(final);
            assert.equal(refreshed.current, false); assert.equal(refreshed.job.status, "stale");
            assert.equal(await store.loadResearchRevisionResult(f.job.id), null);
            const repeated = await store.refreshResearchRevisionJobCurrent(refreshed.job);
            assert.equal(repeated.job.version, refreshed.job.version, "Refreshing stale state is idempotent");
          } else {
            assert.equal(await f.complete(), false, "Later completion observes revocation");
            assert.equal((await loadJob(f))?.status, "stale");
          }
        }
      });
    }
  }
  async function derivedSnapshot(f: Fixture) {
    return {
      job: await loadJob(f),
      sets: await db.select().from(schema.researchRevisionPatchSets).where(eq(schema.researchRevisionPatchSets.jobId, f.job.id)),
      items: await db.select().from(schema.researchRevisionPatchItems).where(eq(schema.researchRevisionPatchItems.jobId, f.job.id)),
      evidence: await db.select().from(schema.researchRevisionPatchEvidence).where(eq(schema.researchRevisionPatchEvidence.jobId, f.job.id)),
      findings: await db.select().from(schema.researchRevisionFindings).where(eq(schema.researchRevisionFindings.jobId, f.job.id)),
      decisions: await db.select().from(schema.researchRevisionPatchDecisions).where(eq(schema.researchRevisionPatchDecisions.jobId, f.job.id)),
      audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
    };
  }
  for (const phase of ["queued", "generate", "review", "decide"] as const) {
    await t.test(`${phase}: actual SQL error propagates without stale transition`, async st => {
      const f = await fixture(phase);
      const operation = phase === "queued" ? () => store.claimNextResearchRevisionJob(f.leaseOwner)
        : phase === "generate" ? () => store.beginResearchRevisionReview({ jobId: f.job.id, owner: f.leaseOwner })
        : phase === "review" ? f.complete : () => store.refreshResearchRevisionJobCurrent(f.job);
      const before = await derivedSnapshot(f);
      const countBefore = injectedSqlErrors;
      driverErrors.length = 0; injectUnexpectedSqlError = true;
      let outcome: Outcome;
      try { outcome = await actors.run("worker", () => settled(operation)); }
      finally { injectUnexpectedSqlError = false; }
      assert.equal(injectedSqlErrors, countBefore + 1, "The query fault must actually be reached");
      st.diagnostic(`SQL_FAULT ${JSON.stringify({ phase, outcome, driverErrors })}`);
      assert.deepEqual(driverErrors, [{ actor: "worker", code: "ER_BAD_FIELD_ERROR" }]);
      assert.deepEqual(outcome, { ok: false, code: "ER_BAD_FIELD_ERROR" });
      assert.deepEqual(await derivedSnapshot(f), before, "Infrastructure error cannot mutate job, patches or audits");
      const recovered = await operation();
      if (phase === "queued") assert.equal((recovered as { publicId: string }).publicId, f.job.publicId);
      else if (phase === "decide") assert.equal((recovered as { current: boolean }).current, true);
      else assert.equal(recovered, true, "Normal retry still works when the database fault is gone");
      const current = await loadJob(f);
      assert.ok(current);
      assert.equal(await store.cancelResearchRevisionJob({ projectId: f.project.id, publicId: f.job.publicId,
        actorId: ownerId, expectedVersion: current.version }), true);
    });
  }
  await t.test("32 locked candidates do not starve the next page or extend the scan with newly queued work", async st => {
    const blocked = await fixture("queued");
    const processing = await editor.researchRevisions.processing({ projectId: blocked.project.id });
    async function enqueue(f: Fixture) {
      const result = await editor.researchRevisions.create({ projectId: f.project.id, manuscriptId: f.manuscriptId,
        baseRevisionId: f.revisionId, targetSectionId: f.sectionId, evidenceIds: [f.evidenceId],
        objective: "Synthetic queue fairness", requestKey: randomUUID(), confirmExternalProcessing: true,
        confirmedGeneratorModelAlias: processing.generatorModelAlias!, confirmedReviewerModelAlias: processing.reviewerModelAlias! });
      const job = await store.findResearchRevisionJob(f.project.id, result.job.id); assert.ok(job); return job;
    }
    for (let i = 1; i < 32; i += 1) await enqueue(blocked);
    const available = await fixture("queued");
    const beginning = new Date("2026-01-01T00:00:00Z");
    await db.update(schema.researchRevisionJobs).set({ createdAt: beginning, nextAttemptAt: null })
      .where(eq(schema.researchRevisionJobs.projectId, blocked.project.id));
    await db.update(schema.researchRevisionJobs).set({ createdAt: new Date(beginning.getTime() + 2_000), nextAttemptAt: null })
      .where(eq(schema.researchRevisionJobs.id, available.job.id));
    const blockedRows = () => db.select().from(schema.researchRevisionJobs)
      .where(eq(schema.researchRevisionJobs.projectId, blocked.project.id)).orderBy(schema.researchRevisionJobs.id);
    const before = await blockedRows(); assert.equal(before.length, 32);
    const holder = await clone!.getConnection();
    let lateJob: typeof schema.researchRevisionJobs.$inferSelect | undefined;
    let claim: Promise<Awaited<ReturnType<typeof store.claimNextResearchRevisionJob>>> | undefined;
    try {
      await holder.beginTransaction();
      await holder.query("select id from research_projects where id = ? for update", [blocked.project.id]);
      const [locks] = await root!.query<mysql.RowDataPacket[]>(
        `select l.OBJECT_NAME from performance_schema.data_locks l
         inner join performance_schema.threads t on t.THREAD_ID = l.THREAD_ID
         where t.PROCESSLIST_ID = ? and l.OBJECT_SCHEMA = ? and l.OBJECT_NAME = 'research_projects'
           and l.LOCK_TYPE = 'RECORD' and l.LOCK_STATUS = 'GRANTED' and l.LOCK_MODE like 'X%'`,
        [holder.threadId, cloneName]);
      assert.ok(locks.length, "The first page's project must really remain locked while claiming the later page");
      afterQuery = async event => {
        if (event.actor !== "worker" || !/from `research_projects`.*for update/i.test(event.sql)) return;
        afterQuery = undefined;
        lateJob = await enqueue(available);
      };
      driverErrors.length = 0;
      claim = actors.run("worker", () => store.claimNextResearchRevisionJob(available.leaseOwner));
      const claimed = await bounded(claim, "Locked first page must not block a later available project");
      assert.ok(lateJob, "Late enqueue must occur after scanning starts");
      assert.equal(claimed?.publicId, available.job.publicId, "Claim the existing later-page job, not a newly enqueued job");
      assert.equal(claimed?.status, "running"); assert.equal(claimed?.attempt, 1);
      assert.equal(claimed?.version, available.job.version + 1); assert.equal(claimed?.leaseOwner, available.leaseOwner);
      assert.deepEqual(await blockedRows(), before, "Skipped jobs retain their status, versions and leases");
      const late = await store.findResearchRevisionJob(available.project.id, lateJob.publicId);
      assert.equal(late?.status, "queued"); assert.equal(late?.version, lateJob.version); assert.equal(late?.attempt, 0);
      assert.deepEqual(driverErrors, []);
      st.diagnostic("FAIRNESS 32 locked jobs unchanged; existing next-page job claimed before lock release; late arrival deferred");
    } finally {
      afterQuery = undefined;
      await holder.rollback(); holder.release();
      if (claim) await claim;
    }
  });
  assert.equal(races, 9); assert.ok(lockWaits >= 7);
  assert.equal(injectedSqlErrors, 4);
  t.diagnostic(`CONCURRENCY ${races} interleavings; ${lockWaits} real two-connection waits; real full-text lineage; no model transport`);
});
