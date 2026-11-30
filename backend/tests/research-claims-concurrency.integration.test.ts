import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Claim concurrency requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Operation = "create" | "metadata" | "chunk";
type Change = "downgrade" | "remove" | "archive";
type Outcome = { ok: true; value: any } | { ok: false; code: string };
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, label: string, ms = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function settled(operation: () => Promise<unknown>): Promise<Outcome> {
  try { return { ok: true, value: await operation() }; }
  catch (error) {
    let cause: unknown = error;
    for (let depth = 0; depth < 6 && cause && typeof cause === "object"; depth += 1) {
      const item = cause as { code?: string; cause?: unknown };
      if (/^ER_[A-Z0-9_]+$/.test(item.code ?? "") || ["NOT_FOUND", "FORBIDDEN", "CONFLICT", "BAD_REQUEST"].includes(item.code ?? "")) {
        return { ok: false, code: item.code! };
      }
      cause = item.cause;
    }
    return { ok: false, code: "INTERNAL_SERVER_ERROR" };
  }
}

test("Claims real MySQL authorization, evidence status and audit interleavings", { skip: !enabled, timeout: 240_000 }, async t => {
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
  let crossrefFixture: { endpoint: string; message: Record<string, unknown> } | undefined;
  let crossrefFixtureResponses = 0;
  let forbiddenFetchAttempts = 0;
  // Exercise the actual DOI router/parser/transactions; only its upstream response is synthetic.
  const external = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (crossrefFixture && url === crossrefFixture.endpoint) {
      crossrefFixtureResponses += 1;
      return Response.json({ message: crossrefFixture.message });
    }
    forbiddenFetchAttempts += 1;
    throw new Error("External requests forbidden");
  });
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `claims_concurrency_${randomUUID().replaceAll("-", "")}`;
  let root: mysql.Connection | undefined;
  let clone: mysql.Pool | undefined;
  let release: (() => void) | undefined;
  t.after(async () => {
    release?.();
    const externalCalls = external.mock.callCount();
    t.mock.restoreAll();
    try {
      await clone?.end();
      if (root) {
        await root.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, []);
        t.diagnostic("CLEANUP private clone absent; fixture residual rows 0; object writes 0; external calls 0");
      }
    } finally { await root?.end(); await client.pool.end(); }
    assert.equal(forbiddenFetchAttempts, 0);
    assert.equal(externalCalls, crossrefFixtureResponses);
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
  await root.query(`create database \`${cloneName}\``);
  const tables = new Set(["users", "audit_logs", "research_projects", "project_members", "research_manuscripts",
    "manuscript_revisions", "manuscript_sections", "research_claims", "claim_evidence", "evidence_regions",
    "research_sources", "source_snapshots", "research_source_chunks", "research_ingestion_jobs", "research_corpus_sources",
    "research_corpora", "research_source_objects", "research_parser_versions", "research_context_packets",
    "research_context_packet_items", "research_summary_jobs", "research_summary_nodes", "research_summary_evidence_anchors",
    "research_summary_inputs", "research_corpus_source_heads", "research_chunk_embeddings", "research_parsed_blocks"]);
  const [foreignKeys] = await root.query<mysql.RowDataPacket[]>(
    `select k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME,
      k.REFERENCED_COLUMN_NAME, k.ORDINAL_POSITION, r.UPDATE_RULE, r.DELETE_RULE
     from information_schema.KEY_COLUMN_USAGE k
     inner join information_schema.REFERENTIAL_CONSTRAINTS r on r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      and r.CONSTRAINT_NAME = k.CONSTRAINT_NAME and r.TABLE_NAME = k.TABLE_NAME
     where k.CONSTRAINT_SCHEMA = ? and k.REFERENCED_TABLE_NAME is not null
     order by k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, ["subject_agent_test"]);
  // Clone the transitive FK closure, then restore every actual FK (LIKE alone omits them).
  for (const table of tables) {
    for (const row of foreignKeys) if (row.TABLE_NAME === table) tables.add(row.REFERENCED_TABLE_NAME);
  }
  const quote = (value: string) => { assert.match(value, /^[a-z0-9_]+$/); return `\`${value}\``; };
  for (const table of tables) await root.query(`create table ${quote(cloneName)}.${quote(table)} like subject_agent_test.${quote(table)}`);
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
  for (const table of ["research_claims", "claim_evidence", "evidence_regions", "research_source_chunks", "source_snapshots"]) {
    assert.ok([...groups.keys()].some(key => key.startsWith(`${table}:`)), `${table} must retain real FKs`);
  }
  const [restored] = await root.query<mysql.RowDataPacket[]>("select CONSTRAINT_NAME from information_schema.REFERENTIAL_CONSTRAINTS where CONSTRAINT_SCHEMA = ?", [cloneName]);
  assert.equal(restored.length, groups.size);
  t.diagnostic(`SCHEMA private tables ${tables.size}; actual foreign keys ${groups.size}`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const actors = new AsyncLocalStorage<"writer" | "contender">();
  type QueryEvent = { sql: string; actor?: "writer" | "contender"; threadId?: number };
  let afterQuery: ((event: QueryEvent) => Promise<void>) | undefined;
  const threadIds = new Map<string, number>();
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
        if (actor) threadIds.set(actor, connection.threadId);
        const result = await query(options, values);
        await afterQuery?.({ sql, actor, threadId: connection.threadId });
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
  const { researchClaimsRouter } = await import("../src/api/research-claims.ts");
  const { researchCorporaRouter } = await import("../src/api/research-corpora.ts");
  const { researchSourcesRouter } = await import("../src/api/research-sources.ts");
  const [ownerInsert] = await db.insert(schema.users).values({ name: "Claims owner", email: "claims-owner@example.invalid", role: "user" });
  const [editorInsert] = await db.insert(schema.users).values({ name: "Claims editor", email: "claims-editor@example.invalid", role: "user" });
  const ownerId = Number(ownerInsert.insertId); const editorId = Number(editorInsert.insertId);
  const context = (id: number) => ({ user: { id, name: "Synthetic claims actor", role: "user" as const }, authMethod: "local" as const, requestId: randomUUID() });
  const editor = researchClaimsRouter.createCaller(context(editorId));
  const ownerCorpus = researchCorporaRouter.createCaller(context(ownerId));
  const ownerSources = researchSourcesRouter.createCaller(context(ownerId));
  async function fixture() {
    const marker = randomUUID();
    const [project] = await db.insert(schema.researchProjects).values({ ownerId, title: "Synthetic claims project" });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values([{ projectId, userId: ownerId, role: "owner" }, { projectId, userId: editorId, role: "editor" }]);
    const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: "Synthetic claims manuscript", createdBy: ownerId });
    const manuscriptId = Number(manuscript.insertId);
    const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1, contentHash: hash(marker), idempotencyKey: marker, createdBy: ownerId });
    const revisionId = Number(revision.insertId);
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, manuscriptId));
    const [section] = await db.insert(schema.manuscriptSections).values({ projectId, manuscriptId, revisionId, sectionKey: "body", heading: "Body", level: 1, sortOrder: 0, content: "Synthetic body", contentHash: hash("Synthetic body") });
    const sectionId = Number(section.insertId);
    const [claim] = await db.insert(schema.researchClaims).values({ projectId, manuscriptId, revisionId, sectionId, claimText: "Existing synthetic claim", claimHash: hash(marker), createdBy: ownerId });
    const claimId = Number(claim.insertId);
    const [corpus] = await db.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId, name: "Synthetic corpus", createdBy: ownerId });
    const corpusId = Number(corpus.insertId);
    const [object] = await db.insert(schema.researchSourceObjects).values({ publicId: randomUUID(), projectId, sha256: hash(marker), byteSize: 100,
      storageProvider: "local", storageBucket: "test", storageKey: `synthetic/${marker}`, originalFilename: "synthetic.md", mediaType: "text/markdown", detectedFormat: "markdown", license: "synthetic", createdBy: ownerId });
    const objectId = Number(object.insertId);
    const [source] = await db.insert(schema.researchSources).values({ projectId, canonicalType: "object_sha256", canonicalKey: hash(marker), title: "Synthetic source", provider: "private_upload", createdBy: ownerId });
    const sourceId = Number(source.insertId);
    const [snapshot] = await db.insert(schema.sourceSnapshots).values({ projectId, sourceId, objectId, contentHash: hash(marker), snapshotType: "fulltext", provider: "private_upload", rawPayload: { synthetic: true }, retrievedAt: new Date(), parserVersion: "claims-test@1" });
    const snapshotId = Number(snapshot.insertId);
    const [parser] = await db.insert(schema.researchParserVersions).values({ publicId: randomUUID(), projectId, parserName: "claims-test", parserVersion: "1", artifactDigest: hash("parser"), configHash: hash("config"), supportedFormats: ["markdown"], status: "active", createdBy: ownerId });
    const parserVersionId = Number(parser.insertId);
    const [corpusSource] = await db.insert(schema.researchCorpusSources).values({ publicId: randomUUID(), projectId, corpusId, sourceId, snapshotId, objectId, status: "ready", createdBy: ownerId });
    const corpusSourceId = Number(corpusSource.insertId);
    const [job] = await db.insert(schema.researchIngestionJobs).values({ publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId, status: "completed", phase: "finalize", requestKey: hash(marker), inputHash: hash(marker), completedAt: new Date(), createdBy: ownerId });
    const ingestionJobId = Number(job.insertId);
    const [chunk] = await db.insert(schema.researchSourceChunks).values({ publicId: randomUUID(), projectId, corpusSourceId, snapshotId, ingestionJobId, parserVersionId, chunkKey: hash(marker), ordinal: 0, strategy: "paragraph", strategyVersion: "1", startOffset: 0, endOffset: 14, pageStart: 1, pageEnd: 1, sectionPath: ["Body"], tokenCount: 4, content: "Synthetic text", contentHash: hash("Synthetic text"), status: "active" });
    return { marker, projectId, manuscriptId, revisionId, sectionId, claimId, corpusId, objectId, sourceId, snapshotId, corpusSourceId, ingestionJobId, chunkId: Number(chunk.insertId) };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const write = (operation: Operation, f: Fixture, supportType: "supports" | "contradicts" | "context" = "supports") => operation === "create"
    ? editor.create({ projectId: f.projectId, manuscriptId: f.manuscriptId, revisionId: f.revisionId, sectionId: f.sectionId, claimText: "New synthetic claim" })
    : operation === "metadata" ? editor.attachEvidence({ projectId: f.projectId, claimId: f.claimId, sourceSnapshotId: f.snapshotId, evidenceKind: "metadata", supportType, locator: "Synthetic title" })
      : editor.attachChunkEvidence({ projectId: f.projectId, claimId: f.claimId, chunkId: f.chunkId, supportType });
  const snapshot = async (f: Fixture) => ({
    claims: await db.select().from(schema.researchClaims).where(eq(schema.researchClaims.projectId, f.projectId)).orderBy(schema.researchClaims.id),
    evidence: await db.select().from(schema.claimEvidence).where(eq(schema.claimEvidence.projectId, f.projectId)).orderBy(schema.claimEvidence.id),
    regions: await db.select().from(schema.evidenceRegions).where(eq(schema.evidenceRegions.projectId, f.projectId)).orderBy(schema.evidenceRegions.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  const denial = (change: Change) => ({ ok: false, code: change === "remove" ? "NOT_FOUND" : change === "archive" ? "CONFLICT" : "FORBIDDEN" });
  async function changeAccess(f: Fixture, change: Change) {
    await db.transaction(async tx => {
      await tx.select().from(schema.researchProjects).where(eq(schema.researchProjects.id, f.projectId)).for("update");
      await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId))).for("update");
      if (change === "archive") await tx.update(schema.researchProjects).set({ status: "archived", archivedAt: new Date() }).where(eq(schema.researchProjects.id, f.projectId));
      else if (change === "remove") await tx.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
      else await tx.update(schema.projectMembers).set({ role: "viewer" }).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
    });
  }
  async function afterPreflight(operation: () => Promise<unknown>, mutate: () => Promise<void>, f: Fixture,
    barrier = /from `research_projects` inner join `project_members`/) {
    const reached = latch(); const resume = latch(); release = resume.resolve;
    afterQuery = async event => {
      if (event.actor !== "writer" || !barrier.test(event.sql) || /for update/i.test(event.sql)) return;
      afterQuery = undefined; reached.resolve(); await resume.promise;
    };
    const pending = actors.run("writer", () => settled(operation));
    try {
      await bounded(reached.promise, "Permission preflight not reached");
      await mutate(); const before = await snapshot(f); resume.resolve();
      const result = await bounded(pending, "Writer did not settle");
      const after = await snapshot(f);
      t.diagnostic(`PREFLIGHT result=${result.ok ? "SUCCESS" : result.code}; claim_delta=${after.claims.length - before.claims.length}; evidence_delta=${after.evidence.length - before.evidence.length}; audit_delta=${after.audits.length - before.audits.length}`);
      return { result, before, after };
    } finally { resume.resolve(); afterQuery = undefined; await pending; }
  }
  let lockWaits = 0;
  const writeBarrier = (operation: Operation) => operation === "create"
    ? /^insert into `research_claims`/i : /^update `research_claims`/i;
  async function interleave(first: () => Promise<unknown>, second: () => Promise<unknown>, match = /from `research_projects`.*for update/i) {
    threadIds.clear();
    const held = latch(); const resume = latch(); release = resume.resolve;
    afterQuery = async event => {
      if (event.actor !== "writer" || !match.test(event.sql)) return;
      afterQuery = undefined; held.resolve(); await resume.promise;
    };
    const firstResult = actors.run("writer", () => settled(first));
    let secondResult: Promise<Outcome> | undefined; let secondDone = false;
    try {
      await bounded(held.promise, "First SQL barrier not reached", 1_500);
      secondResult = actors.run("contender", () => settled(second)).then(value => { secondDone = true; return value; });
      let observed = false; const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [rows] = await root!.query<mysql.RowDataPacket[]>(
          `select w.REQUESTING_THREAD_ID from performance_schema.data_lock_waits w
           inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
           inner join performance_schema.threads r on r.THREAD_ID = w.REQUESTING_THREAD_ID
           where b.PROCESSLIST_ID = ? and r.PROCESSLIST_ID = ?`,
          [threadIds.get("writer") ?? -1, threadIds.get("contender") ?? -1]);
        if (rows.length) { observed = true; break; }
        assert.equal(secondDone, false, "Second operation must wait on a real MySQL lock");
        await delay(10);
      }
      assert.equal(observed, true, "Expected real two-connection InnoDB lock wait");
      assert.notEqual(threadIds.get("writer"), threadIds.get("contender")); lockWaits += 1;
      resume.resolve();
      const results = [await bounded(firstResult, "First operation did not settle"), await bounded(secondResult, "Second operation did not settle")] as const;
      const report = (result: Outcome) => result.ok
        ? `SUCCESS/created=${result.value?.created ?? "na"}/status=${result.value?.claimStatus ?? result.value?.status ?? "na"}` : result.code;
      t.diagnostic(`SQL_WAIT first=${report(results[0])}; second=${report(results[1])}`);
      return results;
    } finally { resume.resolve(); afterQuery = undefined; await firstResult; if (secondResult) await secondResult; }
  }

  for (const operation of ["create", "metadata", "chunk"] as const) {
    for (const change of ["downgrade", "remove", "archive"] as const) {
      await t.test(`${operation}: ${change} committed after preflight denies all writes`, async () => {
        const f = await fixture();
        const observed = await afterPreflight(() => write(operation, f), () => changeAccess(f, change), f);
        assert.deepEqual(observed.result, denial(change)); assert.deepEqual(observed.after, observed.before);
      });
      for (const revokerFirst of [false, true]) {
        await t.test(`${operation}: ${change}, ${revokerFirst ? "revoker" : "writer"} owns project first`, async () => {
          const f = await fixture(); const before = await snapshot(f);
          const one = () => revokerFirst ? changeAccess(f, change) : write(operation, f);
          const two = () => revokerFirst ? write(operation, f) : changeAccess(f, change);
          const results = await interleave(one, two);
          assert.equal(results[revokerFirst ? 0 : 1].ok, true);
          const writer = results[revokerFirst ? 1 : 0];
          const after = await snapshot(f);
          if (revokerFirst) { assert.deepEqual(writer, denial(change)); assert.deepEqual(after, before); }
          else {
            assert.equal(writer.ok, true);
            assert.equal(after.audits.length - before.audits.length, 1);
            assert.equal(after.claims.length - before.claims.length, operation === "create" ? 1 : 0);
            assert.equal(after.evidence.length - before.evidence.length, operation === "create" ? 0 : 1);
          }
          assert.deepEqual(await settled(() => write(operation, f)), denial(change));
          assert.deepEqual(await snapshot(f), after);
        });
      }
    }
  }

  for (const operation of ["create", "metadata", "chunk"] as const) {
    await t.test(`${operation}: manuscript archived at transaction entry rejects stale target validation`, async () => {
      const f = await fixture();
      const observed = await afterPreflight(() => write(operation, f), async () => {
        await db.update(schema.researchManuscripts).set({ archivedAt: new Date() }).where(eq(schema.researchManuscripts.id, f.manuscriptId));
      }, f, /^(begin|start transaction)/i);
      assert.deepEqual(observed.result, { ok: false, code: "NOT_FOUND" }); assert.deepEqual(observed.after, observed.before);
    });
    await t.test(`${operation}: manuscript archived after preflight rejects writes`, async () => {
      const f = await fixture();
      const observed = await afterPreflight(() => write(operation, f), async () => {
        await db.update(schema.researchManuscripts).set({ archivedAt: new Date() }).where(eq(schema.researchManuscripts.id, f.manuscriptId));
      }, f);
      assert.deepEqual(observed.result, { ok: false, code: "NOT_FOUND" }); assert.deepEqual(observed.after, observed.before);
    });
    await t.test(`${operation}: duplicate requests return one creation and one audit`, async () => {
      const f = await fixture(); const before = await snapshot(f);
      const [first, second] = await interleave(() => write(operation, f), () => write(operation, f), writeBarrier(operation));
      assert.equal(first.ok, true); assert.equal(second.ok, true);
      if (first.ok && second.ok) {
        assert.equal(first.value.id, second.value.id); assert.equal(first.value.created, true); assert.equal(second.value.created, false);
      }
      const after = await snapshot(f);
      assert.equal(after.audits.length - before.audits.length, 1);
      assert.equal(after.evidence.length, operation === "create" ? 0 : 1);
      assert.equal(after.regions.length, operation === "chunk" ? 1 : 0);
    });
    await t.test(`${operation}: audit failure rolls back all claim/evidence/region changes`, async () => {
      const f = await fixture(); const before = await snapshot(f);
      await clone!.query("create trigger reject_claim_audit before insert on audit_logs for each row signal sqlstate '45000' set message_text = 'Synthetic audit failure'");
      try {
        assert.deepEqual(await settled(() => write(operation, f)), { ok: false, code: "ER_SIGNAL_EXCEPTION" });
        assert.deepEqual(await snapshot(f), before);
      } finally { await clone!.query("drop trigger if exists reject_claim_audit"); }
    });
  }
  for (const operation of ["metadata", "chunk"] as const) {
    await t.test(`${operation}: claim archived at transaction entry rejects stale target validation`, async () => {
      const f = await fixture();
      const observed = await afterPreflight(() => write(operation, f), async () => {
        await db.update(schema.researchClaims).set({ archivedAt: new Date() }).where(eq(schema.researchClaims.id, f.claimId));
      }, f, /^(begin|start transaction)/i);
      assert.deepEqual(observed.result, { ok: false, code: "NOT_FOUND" }); assert.deepEqual(observed.after, observed.before);
    });
    for (const target of ["claim", "source"] as const) {
      await t.test(`${operation}: archived ${target} rejects writes`, async () => {
        const f = await fixture();
        const observed = await afterPreflight(() => write(operation, f), async () => {
          if (target === "claim") await db.update(schema.researchClaims).set({ archivedAt: new Date() }).where(eq(schema.researchClaims.id, f.claimId));
          else await db.update(schema.researchSources).set({ archivedAt: new Date() }).where(eq(schema.researchSources.id, f.sourceId));
        }, f);
        assert.deepEqual(observed.result, { ok: false, code: "NOT_FOUND" }); assert.deepEqual(observed.after, observed.before);
      });
    }
  }
  for (const firstKind of ["metadata", "chunk"] as const) {
    for (const secondKind of ["metadata", "chunk"] as const) {
      await t.test(`${firstKind} contradiction then ${secondKind} support preserves contested status`, async () => {
        const f = await fixture(); const before = await snapshot(f);
        const [first, second] = await interleave(() => write(firstKind, f, "contradicts"), () => write(secondKind, f, "supports"), writeBarrier(firstKind));
        assert.equal(first.ok, true); assert.equal(second.ok, true);
        if (second.ok) assert.equal(second.value.claimStatus, "contested");
        const after = await snapshot(f);
        assert.equal(after.claims[0]!.status, "contested"); assert.equal(after.evidence.length, 2);
        assert.equal(after.audits.length - before.audits.length, 2);
      });
    }
  }
  const revoke = (f: Fixture) => ownerCorpus.sources.revoke({ projectId: f.projectId, corpusSourceId: f.corpusSourceId, expectedVersion: 1, scope: "corpus", reason: "Synthetic concurrency revocation" });
  for (const revokerFirst of [false, true]) {
    await t.test(`chunk attachment and actual corpus revoke: ${revokerFirst ? "revoker" : "writer"} first`, async () => {
      const f = await fixture(); const before = await snapshot(f);
      const [first, second] = await interleave(() => revokerFirst ? revoke(f) : write("chunk", f), () => revokerFirst ? write("chunk", f) : revoke(f), revokerFirst ? /from `research_projects`.*for update/i : writeBarrier("chunk"));
      assert.equal((revokerFirst ? first : second).ok, true);
      if (revokerFirst) assert.deepEqual(second, { ok: false, code: "NOT_FOUND" }); else assert.equal(first.ok, true);
      const after = await snapshot(f);
      assert.equal(after.claims[0]!.status, "unsupported");
      assert.equal(after.evidence.length, revokerFirst ? 0 : 1);
      assert.ok(after.regions.every(region => region.originChunkId === null));
      assert.equal(after.audits.length - before.audits.length, revokerFirst ? 1 : 2);
      assert.deepEqual(await settled(() => write("chunk", f)), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await snapshot(f), after);
    });
    await t.test(`metadata support and actual corpus revoke: ${revokerFirst ? "revoker" : "writer"} first`, async () => {
      const f = await fixture(); await write("chunk", f, "contradicts");
      const before = await snapshot(f);
      const [first, second] = await interleave(() => revokerFirst ? revoke(f) : write("metadata", f), () => revokerFirst ? write("metadata", f) : revoke(f), revokerFirst ? /from `research_projects`.*for update/i : writeBarrier("metadata"));
      assert.equal(first.ok, true); assert.equal(second.ok, true);
      const after = await snapshot(f);
      assert.equal(after.claims[0]!.status, "supported"); assert.equal(after.evidence.length, 2);
      assert.equal(after.regions[0]!.originChunkId, null);
      assert.equal(after.audits.length - before.audits.length, 2);
    });
  }
  for (const importerFirst of [true, false]) {
    await t.test(`actual DOI import versus metadata attachment: ${importerFirst ? "importer" : "attachment"} first`, async () => {
      const f = await fixture();
      const doi = `10.55555/q57-${randomUUID()}`;
      crossrefFixture = { endpoint: `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
        message: { DOI: doi, title: ["Synthetic Crossref concurrency record"], type: "journal-article",
          author: [{ given: "Synthetic", family: "Author" }], published: { "date-parts": [[2026, 9, 17]] } } };
      const fetchesBefore = crossrefFixtureResponses;
      try {
        const imported = await ownerSources.importDoi({ projectId: f.projectId, doi });
        const target = { ...f, snapshotId: imported.snapshotId };
        const before = await snapshot(f);
        const sourceRows = await db.select().from(schema.researchSources).where(eq(schema.researchSources.projectId, f.projectId));
        const snapshotRows = await db.select().from(schema.sourceSnapshots).where(eq(schema.sourceSnapshots.projectId, f.projectId));
        const importAgain = () => ownerSources.importDoi({ projectId: f.projectId, doi });
        const attach = () => write("metadata", target);
        const results = await interleave(importerFirst ? importAgain : attach, importerFirst ? attach : importAgain,
          importerFirst ? /^insert into `research_sources`/i : writeBarrier("metadata"));
        const importedAgain = results[importerFirst ? 0 : 1];
        const attached = results[importerFirst ? 1 : 0];
        assert.equal(importedAgain.ok, true, "Actual DOI import must not deadlock against evidence association");
        assert.equal(attached.ok, true, "Actual evidence association must not deadlock against DOI import");
        if (importedAgain.ok) assert.deepEqual(importedAgain.value, { ...imported, snapshotCreated: false });
        const after = await snapshot(f);
        assert.equal(after.evidence.length, 1);
        assert.equal(after.evidence[0]!.sourceSnapshotId, imported.snapshotId);
        assert.equal(after.claims[0]!.status, "supported");
        assert.equal(after.audits.length - before.audits.length, 2);
        assert.deepEqual(after.audits.slice(before.audits.length).map(row => row.action).sort(),
          ["research_claim.attach_evidence", "research_source.import_doi"]);
        assert.deepEqual(await db.select().from(schema.researchSources).where(eq(schema.researchSources.projectId, f.projectId)), sourceRows);
        assert.deepEqual(await db.select().from(schema.sourceSnapshots).where(eq(schema.sourceSnapshots.projectId, f.projectId)), snapshotRows);
        assert.equal(crossrefFixtureResponses - fetchesBefore, 2, "Both imports must pass through the real Crossref adapter");
        assert.equal((await attach()).created, false);
        assert.deepEqual(await snapshot(f), after, "Evidence replay may not add another audit");
      } finally { crossrefFixture = undefined; }
    });
  }
  await t.test("real registration, claim and parsing reach a ready source/new running job without resetting completed history", async () => {
    const f = await fixture();
    const bytes = Buffer.from(f.marker);
    // The prior completed generation is synthetic. Its upload identity matches production;
    // all transitions for the new generation below use the actual store functions.
    await db.update(schema.researchSources).set({ canonicalType: "upload", canonicalKey: `upload:${hash(f.marker)}` })
      .where(eq(schema.researchSources.id, f.sourceId));
    await db.update(schema.researchSourceObjects).set({ byteSize: bytes.length }).where(eq(schema.researchSourceObjects.id, f.objectId));
    const [object] = await db.select().from(schema.researchSourceObjects).where(eq(schema.researchSourceObjects.id, f.objectId));
    const [oldJob] = await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.id, f.ingestionJobId));
    const store = await import("../src/lib/research-ingestion-store.ts");
    const { parseResearchSource } = await import("../src/lib/research-ingestion-parser.ts");
    const registered = await store.createOrReuseResearchIngestion({ projectId: f.projectId, corpusId: f.corpusId,
      requestKey: randomUUID(), license: "synthetic", actor: context(ownerId).user,
      stored: { sha256: object!.sha256, objectKey: object!.storageKey, byteSize: bytes.length, mimeType: "text/markdown",
        detectedFormat: "markdown", originalFilename: "synthetic.md", created: false } });
    assert.equal(registered.corpusSourceId, f.corpusSourceId);
    assert.notEqual(registered.job.id, f.ingestionJobId);
    const claimed = await store.claimNextResearchIngestionJob("q57-real-registration-worker");
    assert.equal(claimed?.job.id, registered.job.id);
    assert.equal(claimed!.job.status, "running");
    const parsed = parseResearchSource({ bytes, mimeType: "text/markdown" });
    const blockIds = await store.persistResearchParsedBlocks({ job: claimed!.job, parsed });
    await store.persistResearchSourceChunks({ job: claimed!.job, parsed, blockIds });
    const [source] = await db.select().from(schema.researchCorpusSources).where(eq(schema.researchCorpusSources.id, f.corpusSourceId));
    const [chunk] = await db.select().from(schema.researchSourceChunks).where(eq(schema.researchSourceChunks.ingestionJobId, registered.job.id));
    assert.equal(source!.status, "ready");
    assert.ok(chunk); assert.equal(chunk.contentHash, parsed.chunks[0]!.contentHash);
    const before = await snapshot(f);
    const [worker, writer] = await interleave(() => store.completeResearchIngestion({ jobId: registered.job.id,
      owner: "q57-real-registration-worker", expectedCheckpointVersion: claimed!.job.checkpointVersion, checkpoint: { schemaVersion: 1 } }),
    () => write("chunk", { ...f, chunkId: chunk.id, ingestionJobId: registered.job.id }), /from `research_ingestion_jobs`.*for update/i);
    assert.deepEqual(worker, { ok: true, value: true }); assert.equal(writer.ok, true);
    const after = await snapshot(f);
    assert.equal(after.evidence.length, 1); assert.equal(after.claims[0]!.status, "supported");
    assert.equal(after.regions[0]!.originIngestionJobId, registered.job.id);
    assert.equal(after.regions[0]!.originChunkId, chunk.id);
    assert.equal(after.audits.length - before.audits.length, 1);
    const [unchangedOldJob] = await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.id, f.ingestionJobId));
    assert.deepEqual(unchangedOldJob, oldJob, "The completed prior generation must never transition back to running");
    const [head] = await db.select().from(schema.researchCorpusSourceHeads).where(eq(schema.researchCorpusSourceHeads.corpusSourceId, f.corpusSourceId));
    assert.equal(head!.ingestionJobId, registered.job.id);
  });
  await t.test("chunk current reads preserve ingestion worker job-before-source lock order", async () => {
    const f = await fixture();
    // Reprocessing may keep a previously ready source while its new job is still running.
    await db.update(schema.researchIngestionJobs).set({ status: "running", leaseOwner: "synthetic-worker", completedAt: null })
      .where(eq(schema.researchIngestionJobs.id, f.ingestionJobId));
    const before = await snapshot(f);
    const { completeResearchIngestion } = await import("../src/lib/research-ingestion-store.ts");
    const [worker, writer] = await interleave(() => completeResearchIngestion({ jobId: f.ingestionJobId,
      owner: "synthetic-worker", expectedCheckpointVersion: 0, checkpoint: { schemaVersion: 1 } }),
    () => write("chunk", f), /from `research_ingestion_jobs`.*for update/i);
    assert.equal(worker.ok, true); if (worker.ok) assert.equal(worker.value, true);
    assert.equal(writer.ok, true);
    const after = await snapshot(f);
    assert.equal(after.evidence.length, 1); assert.equal(after.claims[0]!.status, "supported");
    assert.equal(after.audits.length - before.audits.length, 1);
  });
  await t.test("new parser job switches the same source head while old completed chunk is attached", async () => {
    const f = await fixture();
    await db.insert(schema.researchCorpusSourceHeads).values({ projectId: f.projectId, corpusSourceId: f.corpusSourceId,
      snapshotId: f.snapshotId, ingestionJobId: f.ingestionJobId, generation: 1, activatedAt: new Date() });
    const [parser] = await db.insert(schema.researchParserVersions).values({ publicId: randomUUID(), projectId: f.projectId,
      parserName: "claims-test-next", parserVersion: "2", artifactDigest: hash("parser-next"), configHash: hash("config-next"),
      supportedFormats: ["markdown"], status: "active", createdBy: ownerId });
    const [nextJob] = await db.insert(schema.researchIngestionJobs).values({ publicId: randomUUID(), projectId: f.projectId,
      corpusId: f.corpusId, corpusSourceId: f.corpusSourceId, snapshotId: f.snapshotId, parserVersionId: Number(parser.insertId),
      status: "running", phase: "finalize", requestKey: hash(randomUUID()), inputHash: hash(randomUUID()),
      leaseOwner: "synthetic-next-parser", createdBy: ownerId });
    const nextJobId = Number(nextJob.insertId);
    const { completeResearchIngestion } = await import("../src/lib/research-ingestion-store.ts");
    const before = await snapshot(f);
    const [worker, writer] = await interleave(() => completeResearchIngestion({ jobId: nextJobId,
      owner: "synthetic-next-parser", expectedCheckpointVersion: 0, checkpoint: { schemaVersion: 1 } }),
    () => write("chunk", f), /from `research_corpus_sources`.*for update/i);
    assert.deepEqual(worker, { ok: true, value: true }); assert.equal(writer.ok, true);
    const [head] = await db.select().from(schema.researchCorpusSourceHeads).where(eq(schema.researchCorpusSourceHeads.corpusSourceId, f.corpusSourceId));
    assert.equal(head!.ingestionJobId, nextJobId); assert.equal(head!.generation, 2);
    const after = await snapshot(f);
    assert.equal(after.regions[0]!.originIngestionJobId, f.ingestionJobId);
    assert.equal(after.claims[0]!.status, "supported"); assert.equal(after.audits.length - before.audits.length, 1);
  });
  for (const workerAction of ["complete", "cancel"] as const) {
    await t.test(`completed job rejects ${workerAction} while chunk attachment remains valid`, async () => {
      const f = await fixture(); const before = await snapshot(f);
      const store = await import("../src/lib/research-ingestion-store.ts");
      const [worker, writer] = await interleave(() => workerAction === "complete"
        ? store.completeResearchIngestion({ jobId: f.ingestionJobId, owner: "synthetic-worker", expectedCheckpointVersion: 0, checkpoint: { schemaVersion: 1 } })
        : store.requestResearchIngestionCancel(f.ingestionJobId, ownerId, "Synthetic cancellation"),
      () => write("chunk", f), /from `research_ingestion_jobs`.*for update/i);
      assert.deepEqual(worker, { ok: true, value: false }); assert.equal(writer.ok, true);
      const after = await snapshot(f);
      assert.equal(after.evidence.length, 1); assert.equal(after.regions[0]!.originChunkId, f.chunkId);
      assert.equal(after.audits.length - before.audits.length, 1);
    });
  }
  await t.test("queued ingestion cancellation deletes its real FK chunk before blocked attachment resumes", async () => {
    const f = await fixture();
    await db.update(schema.researchIngestionJobs).set({ status: "queued", completedAt: null })
      .where(eq(schema.researchIngestionJobs.id, f.ingestionJobId));
    const before = await snapshot(f);
    const { requestResearchIngestionCancel } = await import("../src/lib/research-ingestion-store.ts");
    const [worker, writer] = await interleave(() => requestResearchIngestionCancel(f.ingestionJobId, ownerId, "Synthetic cancellation"),
      () => write("chunk", f), /from `research_ingestion_jobs`.*for update/i);
    assert.deepEqual(worker, { ok: true, value: true }); assert.deepEqual(writer, { ok: false, code: "NOT_FOUND" });
    assert.deepEqual(await snapshot(f), before);
    assert.equal((await db.select().from(schema.researchSourceChunks).where(eq(schema.researchSourceChunks.id, f.chunkId))).length, 0);
    const [job] = await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.id, f.ingestionJobId));
    assert.equal(job!.status, "cancelled");
  });
  for (const operation of ["create", "metadata", "chunk"] as const) {
    for (const state of ["reviewer", "archived-viewer", "archived-missing", "hidden-project"] as const) {
      await t.test(`${operation}: ${state} preserves access-denial priority`, async () => {
        const f = await fixture();
        if (state === "reviewer") await db.update(schema.projectMembers).set({ role: "reviewer" })
          .where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
        if (state.startsWith("archived")) {
          await changeAccess(f, "archive");
          await changeAccess(f, state === "archived-missing" ? "remove" : "downgrade");
        }
        const before = await snapshot(f);
        const input = state === "hidden-project" ? { ...f, projectId: f.projectId + 1_000_000 } : f;
        assert.deepEqual(await settled(() => write(operation, input)), { ok: false,
          code: state === "hidden-project" || state === "archived-missing" ? "NOT_FOUND" : "FORBIDDEN" });
        assert.deepEqual(await snapshot(f), before);
      });
    }
  }
  for (const state of ["object-revoked", "object-deleted", "job-incomplete", "chunk-invalidated"] as const) {
    await t.test(`chunk: ${state} at transaction entry denies without writes`, async () => {
      const f = await fixture();
      const observed = await afterPreflight(() => write("chunk", f), async () => {
        if (state === "object-revoked") await db.update(schema.researchSourceObjects).set({ revokedAt: new Date() }).where(eq(schema.researchSourceObjects.id, f.objectId));
        if (state === "object-deleted") await db.update(schema.researchSourceObjects).set({ deletedAt: new Date() }).where(eq(schema.researchSourceObjects.id, f.objectId));
        if (state === "job-incomplete") await db.update(schema.researchIngestionJobs).set({ status: "failed" }).where(eq(schema.researchIngestionJobs.id, f.ingestionJobId));
        if (state === "chunk-invalidated") await db.update(schema.researchSourceChunks).set({ status: "invalidated" }).where(eq(schema.researchSourceChunks.id, f.chunkId));
      }, f, /^(begin|start transaction)/i);
      assert.deepEqual(observed.result, { ok: false, code: "NOT_FOUND" }); assert.deepEqual(observed.after, observed.before);
    });
  }
  await t.test("evidence contracts preserve typed snapshots, canonical locators, dedup and audit redaction", async () => {
    const f = await fixture();
    const before = await snapshot(f);
    await db.update(schema.sourceSnapshots).set({ snapshotType: "metadata" }).where(eq(schema.sourceSnapshots.id, f.snapshotId));
    for (const evidenceKind of ["fulltext", "abstract", "search_snippet", "inference"] as const) {
      assert.deepEqual(await settled(() => editor.attachEvidence({ projectId: f.projectId, claimId: f.claimId,
        sourceSnapshotId: f.snapshotId, evidenceKind, supportType: "supports", locator: "Synthetic locator", excerpt: "Synthetic private excerpt" })),
      { ok: false, code: "BAD_REQUEST" });
      assert.deepEqual(await snapshot(f), before);
    }
    await db.update(schema.sourceSnapshots).set({ snapshotType: "fulltext" }).where(eq(schema.sourceSnapshots.id, f.snapshotId));
    const result = await write("chunk", f, "context");
    const after = await snapshot(f);
    assert.equal(after.claims[0]!.status, "unsupported"); assert.equal(result.created, true);
    assert.equal(after.evidence[0]!.excerpt, null); assert.match(after.evidence[0]!.locator, /p\. 1/);
    assert.equal(after.regions[0]!.contentHash, hash("Synthetic text"));
    assert.doesNotMatch(JSON.stringify(after.audits), /Synthetic private excerpt|Synthetic text/);
    assert.deepEqual(await write("chunk", f, "context"), { ...result, created: false });
    assert.deepEqual(await snapshot(f), after);
  });
  await t.test("cross-project IDs and actual composite FKs reject invalid evidence lineage", async () => {
    const f = await fixture(); const other = await fixture(); const before = await snapshot(f);
    for (const operation of ["create", "metadata", "chunk"] as const) {
      assert.deepEqual(await settled(() => write(operation, { ...other, projectId: f.projectId })), { ok: false, code: "NOT_FOUND" });
    }
    assert.deepEqual(await settled(() => write("metadata", { ...f, snapshotId: other.snapshotId })), { ok: false, code: "NOT_FOUND" });
    assert.deepEqual(await settled(() => write("chunk", { ...f, chunkId: other.chunkId })), { ok: false, code: "NOT_FOUND" });
    assert.deepEqual(await settled(() => db.insert(schema.claimEvidence).values({ projectId: f.projectId, claimId: f.claimId,
      sourceSnapshotId: other.snapshotId, evidenceKey: hash(randomUUID()), evidenceKind: "metadata", supportType: "context", locator: "Synthetic", createdBy: editorId })),
    { ok: false, code: "ER_NO_REFERENCED_ROW_2" });
    assert.deepEqual(await snapshot(f), before);
  });
  t.diagnostic(`LOCK_WAITS ${lockWaits} verified real two-connection MySQL waits; external HTTP 0; synthetic Crossref responses ${crossrefFixtureResponses}`);
});
