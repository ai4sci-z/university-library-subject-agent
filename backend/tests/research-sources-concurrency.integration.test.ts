import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Source concurrency requires the isolated 127.0.0.1:3307 DATABASE_URL");
}
type Change = "downgrade" | "remove" | "archive";
type Actor = "writer" | "contender";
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
async function settled(operation: () => Promise<unknown>): Promise<Outcome> {
  try { return { ok: true, value: await operation() }; }
  catch (error) {
    const domain = error as { code?: string; cause?: unknown };
    if (["NOT_FOUND", "FORBIDDEN", "CONFLICT", "UNAUTHORIZED"].includes(domain.code ?? "")) {
      return { ok: false, code: domain.code! };
    }
    let cause: unknown = error;
    for (let depth = 0; depth < 6 && cause && typeof cause === "object"; depth += 1) {
      const item = cause as { code?: string; cause?: unknown };
      if (/^ER_[A-Z0-9_]+$/.test(item.code ?? "")) return { ok: false, code: item.code! };
      cause = item.cause;
    }
    return { ok: false, code: domain.code ?? "INTERNAL_SERVER_ERROR" };
  }
}

test("DOI import real MySQL fetch-time revocation and atomic snapshots", { skip: !enabled, timeout: 180_000 }, async t => {
  const environment: Record<string, string> = {
    NODE_ENV: "production", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "",
    OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CLAUDE_API_KEY: "", CLAUDE_BASE_URL: "", DEEPSEEK_API_KEY: "", DEEPSEEK_BASE_URL: "",
    WEB_SEARCH_ENDPOINT: "", WEB_SEARCH_API_KEY: "", REDIS_URL: "", CROSSREF_CONTACT_EMAIL: ""
  };
  environment["JWT_SECRET"] = randomUUID();
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let upstream: { endpoint: string; payload: object } | undefined;
  let fetchBarrier: (() => Promise<void>) | undefined;
  let responses = 0; let forbiddenRequests = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (!upstream || endpoint !== upstream.endpoint) {
      forbiddenRequests += 1; throw new Error("External requests forbidden");
    }
    const body = JSON.stringify({ status: "ok", message: upstream.payload });
    responses += 1;
    await fetchBarrier?.();
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `sources_concurrency_${randomUUID().replaceAll("-", "")}`;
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
    assert.equal(forbiddenRequests, 0);
    t.diagnostic(`CLEANUP private clone absent; upstream fixture responses ${responses}; actual network calls 0; object writes 0`);
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
  await root.query(`create database \`${cloneName}\``);
  const tables = new Set(["users", "audit_logs", "research_projects", "project_members", "research_sources", "source_snapshots"]);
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
  // LIKE omits FKs; restore the actual migration constraints, including transitive references.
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
  assert.ok([...groups.keys()].some(key => key.startsWith("source_snapshots:")));
  t.diagnostic(`SCHEMA private tables ${tables.size}; real foreign keys ${groups.size}`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const actors = new AsyncLocalStorage<Actor>();
  type QueryEvent = { sql: string; actor?: Actor };
  let afterQuery: ((event: QueryEvent) => Promise<void>) | undefined;
  let beforeQuery: ((event: QueryEvent) => void) | undefined;
  const threads = new Map<Actor, number>();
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
        beforeQuery?.({ sql, actor });
        const result = await query(options, values);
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
    const result = await directQuery(options, values);
    await afterQuery?.({ sql, actor: actors.getStore() });
    return result;
  });
  t.mock.method(client.pool, "getConnection", clone.getConnection.bind(clone));
  t.mock.method(client.pool, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
  const db = drizzle(clone, { schema, mode: "default" });
  const { researchSourcesRouter } = await import("../src/api/research-sources.ts");
  const userIds: number[] = [];
  for (const name of ["owner", "editor"]) {
    const [row] = await db.insert(schema.users).values({ name: `Sources ${name}`, email: `sources-${name}@example.invalid`, role: "user" });
    userIds.push(Number(row.insertId));
  }
  const [ownerId, editorId] = userIds as [number, number];
  const caller = researchSourcesRouter.createCaller({ user: { id: editorId, name: "Synthetic sources editor", role: "user" },
    authMethod: "local", requestId: randomUUID() });
  function setUpstream(doi: string, title = "Synthetic source") {
    upstream = { endpoint: `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
      payload: { DOI: doi, title: [title], type: "journal-article", author: [{ given: "Test", family: "Author" }],
        published: { "date-parts": [[2026]] }, URL: `https://doi.org/${doi}` } };
  }
  async function fixture() {
    const doi = `10.55555/q58-${randomUUID()}`;
    setUpstream(doi);
    const [row] = await db.insert(schema.researchProjects).values({ ownerId, title: "Synthetic sources project" });
    const projectId = Number(row.insertId);
    await db.insert(schema.projectMembers).values([{ projectId, userId: ownerId, role: "owner" }, { projectId, userId: editorId, role: "editor" }]);
    return { projectId, doi };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const snapshot = async () => ({
    sources: await db.select().from(schema.researchSources).orderBy(schema.researchSources.id),
    snapshots: await db.select().from(schema.sourceSnapshots).orderBy(schema.sourceSnapshots.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  async function changeAccess(f: Fixture, change: Change) {
    await db.transaction(async tx => {
      await tx.select().from(schema.researchProjects).where(eq(schema.researchProjects.id, f.projectId)).for("update");
      await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId))).for("update");
      if (change === "archive") await tx.update(schema.researchProjects).set({ status: "archived", archivedAt: new Date() }).where(eq(schema.researchProjects.id, f.projectId));
      else if (change === "remove") await tx.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
      else await tx.update(schema.projectMembers).set({ role: "viewer" }).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
    });
  }
  const denial = (change: Change) => ({ ok: false, code: change === "remove" ? "NOT_FOUND" : change === "archive" ? "CONFLICT" : "FORBIDDEN" });

  for (const existing of ["new", "same-snapshot", "changed-snapshot"] as const) {
    for (const change of ["downgrade", "remove", "archive"] as const) {
      await t.test(`${existing}: ${change} while fetching denies every write`, async st => {
        const f = await fixture();
        if (existing !== "new") await caller.importDoi(f);
        if (existing === "changed-snapshot") setUpstream(f.doi, "Changed synthetic title");
        const reached = latch(); const resume = latch(); release = resume.resolve;
        fetchBarrier = async () => { reached.resolve(); await resume.promise; };
        const pending = settled(() => caller.importDoi(f));
        try {
          await bounded(reached.promise, "Upstream fetch not reached");
          // Finishes before releasing fetch, proving no project lock is held across network I/O.
          await bounded(changeAccess(f, change), "Network fetch must not hold authorization locks");
          const before = await snapshot();
          resume.resolve();
          const outcome = await bounded(pending, "Import did not settle");
          const after = await snapshot();
          st.diagnostic(`OBSERVED code=${outcome.ok ? "SUCCESS" : outcome.code}; source_delta=${after.sources.length - before.sources.length}; snapshot_delta=${after.snapshots.length - before.snapshots.length}; audit_delta=${after.audits.length - before.audits.length}`);
          assert.deepEqual(outcome, denial(change));
          assert.deepEqual(after, before, "Revoked import must not mutate sources, immutable snapshots or audit rows");
        } finally { resume.resolve(); fetchBarrier = undefined; await pending; }
      });
    }
  }

  let lockWaits = 0;
  async function interleave(firstActor: Actor, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    threads.clear();
    const secondActor = firstActor === "writer" ? "contender" : "writer";
    const held = latch(); const resume = latch(); release = resume.resolve;
    afterQuery = async event => {
      if (event.actor !== firstActor || !/from `research_projects`.*for update/i.test(event.sql)) return;
      afterQuery = undefined; held.resolve(); await resume.promise;
    };
    const firstResult = actors.run(firstActor, () => settled(first));
    let secondResult: Promise<Outcome> | undefined; let secondDone = false;
    try {
      await bounded(held.promise, "Project write lock was not acquired");
      secondResult = actors.run(secondActor, () => settled(second)).then(value => { secondDone = true; return value; });
      let observed = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [rows] = await root!.query<mysql.RowDataPacket[]>(
          `select w.REQUESTING_THREAD_ID from performance_schema.data_lock_waits w
           inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
           inner join performance_schema.threads r on r.THREAD_ID = w.REQUESTING_THREAD_ID
           where b.PROCESSLIST_ID = ? and r.PROCESSLIST_ID = ?`, [threads.get(firstActor) ?? -1, threads.get(secondActor) ?? -1]);
        if (rows.length) { observed = true; break; }
        assert.equal(secondDone, false, "Competing transaction must wait on the project lock");
        await delay(10);
      }
      assert.equal(observed, true, "Expected actual InnoDB contention on two connections");
      assert.notEqual(threads.get(firstActor), threads.get(secondActor));
      lockWaits += 1; resume.resolve();
      return [await bounded(firstResult, "First transaction pending"), await bounded(secondResult, "Second transaction pending")] as const;
    } finally {
      resume.resolve(); afterQuery = undefined;
      await firstResult; if (secondResult) await secondResult;
    }
  }
  for (const change of ["downgrade", "remove", "archive"] as const) {
    for (const first of ["writer", "contender"] as const) {
      await t.test(`${change}: ${first} wins real transaction race`, async () => {
        const f = await fixture(); const before = await snapshot();
        const write = () => caller.importDoi(f); const revoke = () => changeAccess(f, change);
        const results = first === "writer" ? await interleave(first, write, revoke) : await interleave(first, revoke, write);
        const written = results[first === "writer" ? 0 : 1];
        assert.equal(results[first === "writer" ? 1 : 0].ok, true);
        const after = await snapshot();
        if (first === "contender") {
          assert.deepEqual(written, denial(change)); assert.deepEqual(after, before);
        } else {
          assert.equal(written.ok, true);
          assert.equal(after.sources.length - before.sources.length, 1);
          assert.equal(after.snapshots.length - before.snapshots.length, 1);
          assert.equal(after.audits.length - before.audits.length, 1);
          assert.equal(after.audits.at(-1)!.action, "research_source.import_doi");
        }
        const callsBefore = responses;
        assert.deepEqual(await settled(write), denial(change));
        assert.equal(responses, callsBefore, "Preflight rejects before an unnecessary upstream call");
        assert.deepEqual(await snapshot(), after);
      });
    }
  }
  for (const existing of [false, true]) {
    await t.test(`two simultaneous imports: ${existing ? "reuse existing" : "create once"}`, async () => {
      const f = await fixture();
      if (existing) await caller.importDoi(f);
      const before = await snapshot();
      const results = await interleave("writer", () => caller.importDoi(f), () => caller.importDoi(f));
      assert.ok(results[0].ok && results[1].ok);
      assert.equal(results[0].value.sourceId, results[1].value.sourceId);
      assert.equal(results[0].value.snapshotId, results[1].value.snapshotId);
      assert.deepEqual(results.map(row => row.value.snapshotCreated), existing ? [false, false] : [true, false]);
      const after = await snapshot();
      assert.equal(after.sources.length - before.sources.length, existing ? 0 : 1);
      assert.equal(after.snapshots.length - before.snapshots.length, existing ? 0 : 1);
      assert.equal(after.audits.length - before.audits.length, 2, "Each successful request retains its existing audit contract");
    });
  }
  await t.test("changed metadata preserves the original source and creates one immutable snapshot", async () => {
    const f = await fixture(); const first = await caller.importDoi(f);
    const before = await snapshot(); setUpstream(f.doi, "Updated provider metadata");
    const next = await caller.importDoi({ ...f, doi: `https://doi.org/${f.doi.toUpperCase()}` });
    const replay = await caller.importDoi(f); const after = await snapshot();
    assert.equal(next.sourceId, first.sourceId); assert.notEqual(next.snapshotId, first.snapshotId);
    assert.equal(next.snapshotCreated, true); assert.equal(replay.snapshotCreated, false);
    assert.equal(next.snapshotId, replay.snapshotId);
    assert.deepEqual(after.sources, before.sources);
    assert.equal(after.snapshots.length - before.snapshots.length, 1);
    assert.deepEqual(after.snapshots.find(row => row.id === first.snapshotId), before.snapshots.find(row => row.id === first.snapshotId));
  });
  for (const existing of [false, true]) {
    await t.test(`audit failure rolls back ${existing ? "new snapshot on existing source" : "source and snapshot"}`, async () => {
      const f = await fixture();
      if (existing) { await caller.importDoi(f); setUpstream(f.doi, "Rollback candidate"); }
      const before = await snapshot();
      let injected = 0;
      beforeQuery = event => {
        if (/insert into `audit_logs`/i.test(event.sql)) {
          injected += 1; throw new Error("Synthetic audit write failure");
        }
      };
      try { assert.equal((await settled(() => caller.importDoi(f))).ok, false); }
      finally { beforeQuery = undefined; }
      assert.equal(injected, 1, "Failure must occur at the audit insert, after source and snapshot writes");
      assert.deepEqual(await snapshot(), before);
      const recovered = await caller.importDoi(f);
      assert.equal(recovered.snapshotCreated, true);
    });
  }
  await t.test("restoring membership enables an ordinary import retry", async () => {
    const f = await fixture(); await changeAccess(f, "remove");
    assert.deepEqual(await settled(() => caller.importDoi(f)), denial("remove"));
    await db.insert(schema.projectMembers).values({ projectId: f.projectId, userId: editorId, role: "editor" });
    assert.equal((await caller.importDoi(f)).snapshotCreated, true);
    assert.equal((await caller.importDoi(f)).snapshotCreated, false);
  });
  assert.equal(lockWaits, 8);
  t.diagnostic(`CONCURRENCY ${lockWaits} real two-connection lock waits; network held no database locks`);
});
