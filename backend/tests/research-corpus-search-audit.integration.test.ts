import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, test, type TestContext } from "node:test";
import type { SessionUser } from "../src/trpc.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) throw new Error("Isolated MySQL 3307 is required");
// Never inherit daily database/model configuration when running the no-DB guards.
const unavailableDatabase = new URL("mysql://127.0.0.1:9/unused");
unavailableDatabase.username = "unused";
unavailableDatabase.password = "unused";
if (enabled) process.env.DATABASE_URL = TEST_DATABASE_URL;
else process.env.DATABASE_URL = unavailableDatabase.href;
for (const key of ["RESEARCH_EMBED_BASE_URL", "RESEARCH_EMBED_API_KEY", "LLM_API_KEY", "LLM_BASE_URL", "LLM_EMBED_MODEL", "SILICONFLOW_API_KEY",
  "SILICONFLOW_BASE_URL", "RESEARCH_EMBED_MODEL", "RESEARCH_EMBED_MODEL_VERSION", "REDIS_URL",
  "CUSTOM_LLM_API_KEY", "CUSTOM_LLM_BASE_URL", "CUSTOM_LLM_MODEL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "CLAUDE_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "WEB_SEARCH_ENDPOINT"]) process.env[key] = "";

const { db, pool } = await import("../src/db/client.ts");
const schema = await import("../src/db/schema.ts");
const { eq, inArray, getTableName } = await import("drizzle-orm");
const { TRPCError } = await import("@trpc/server");
const { router } = await import("../src/trpc.ts");
const { researchCorporaRouter } = await import("../src/api/research-corpora.ts");
const { auditRouter } = await import("../src/api/audit.ts");
const { parseCsv } = await import("../src/lib/csv-parser.ts");
const { resolveResearchEmbeddingConfig, researchEmbeddingSpaceHash } = await import("../src/lib/research-embedding.ts");
const { createResearchIndexFixture } = await import("./fixtures/research-index-fixture.ts");
const api = router({ researchCorpora: researchCorporaRouter, audit: auditRouter });
const action = "research_corpus.search";
const ipHash = "a".repeat(64);
const privateQuery = "SW15_PRIVATE_QUERY";
const privateExcerpt = `${privateQuery} SW15_PRIVATE_EXCERPT`;
const privateTitle = "SW15_PRIVATE_TITLE";
const privateFilename = "SW15_PRIVATE_FILENAME.txt";
const privateKey = "SW15_PRIVATE_API_KEY";
const privateModel = "SW15_PRIVATE_MODEL";
const privateError = "SW15_PRIVATE_SQL_SENTINEL";
type Fixture = Awaited<ReturnType<typeof createResearchIndexFixture>>;
after(async () => { await pool.end(); });

function caller(user: SessionUser | null, requestId = randomUUID()) {
  return api.createCaller({ user, authMethod: user ? "local" : null, requestId, clientAddressHash: ipHash });
}

function assertPrivateAbsent(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const sentinel of [privateQuery, privateExcerpt, privateTitle, privateFilename, privateKey, privateModel,
    privateError, "SW15_PRIVATE_PROVIDER_BODY", "private-index/", "127.0.0.1:"]) {
    assert.equal(serialized.includes(sentinel), false, "audit leaked private fixture material");
  }
}

async function auditRows(requestId: string) {
  return db.select().from(schema.auditLogs).where(eq(schema.auditLogs.requestId, requestId));
}

async function expectAudit(f: Fixture, requestId: string, expected: {
  mode: "hybrid" | "keyword_fallback" | null; resultCount: number | null;
  limit?: number; corpusId?: number | null; queryChunkId?: number | null; actor?: SessionUser;
  outcome?: "success" | "failure"; reason?: string;
}) {
  const rows = await auditRows(requestId);
  assert.equal(rows.length, 1, "each accepted search must persist exactly one outcome");
  const row = rows[0]!;
  const actor = expected.actor ?? f.owner;
  const corpusId = expected.corpusId === undefined ? f.corpusId : expected.corpusId;
  assert.equal(row.action, action);
  assert.equal(row.actorId, actor.id);
  assert.equal(row.actorRole, actor.role);
  assert.equal(row.ipHash, ipHash);
  assert.equal(row.requestId, requestId);
  assert.equal(row.targetType, corpusId === null ? "research_project" : "research_corpus");
  assert.equal(row.targetId, String(corpusId ?? f.projectId));
  assert.equal(row.outcome, expected.outcome ?? "success");
  assert.equal(row.reason, expected.reason ?? null);
  assert.deepEqual(row.afterValue, {
    projectId: f.projectId, corpusId, queryPresent: true, limit: expected.limit ?? 10,
    queryChunkId: expected.queryChunkId ?? null, mode: expected.mode, resultCount: expected.resultCount
  });
  assertPrivateAbsent(rows);
  return row;
}

async function fixture(t: TestContext) {
  const f = await createResearchIndexFixture(t, [privateExcerpt, `${privateQuery} second private passage`]);
  await db.update(schema.researchSources).set({ title: privateTitle }).where(eq(schema.researchSources.id, f.source.sourceId));
  await db.update(schema.researchSourceObjects).set({ originalFilename: privateFilename })
    .where(eq(schema.researchSourceObjects.id, f.source.objectId));
  return f;
}

async function businessState(f: Fixture) {
  const projectIds = [f.projectId];
  return {
    projects: await db.select().from(schema.researchProjects).where(inArray(schema.researchProjects.id, projectIds)),
    corpora: await db.select().from(schema.researchCorpora).where(inArray(schema.researchCorpora.projectId, projectIds)),
    chunks: await db.select().from(schema.researchSourceChunks).where(inArray(schema.researchSourceChunks.projectId, projectIds)),
    vectors: await f.embeddings(), jobs: await f.jobs(),
    ingestion: await db.select().from(schema.researchIngestionJobs).where(inArray(schema.researchIngestionJobs.projectId, projectIds)),
    sources: await db.select().from(schema.researchCorpusSources).where(inArray(schema.researchCorpusSources.projectId, projectIds)),
    objects: await db.select().from(schema.researchSourceObjects).where(inArray(schema.researchSourceObjects.projectId, projectIds)),
    members: await db.select().from(schema.projectMembers).where(inArray(schema.projectMembers.projectId, projectIds))
  };
}

// Deliberately cause a real MySQL unknown-column failure in one selected query,
// without DDL, triggers, service control or changes to unrelated rows.
function failSql(t: TestContext, matches: (sql: string) => boolean) {
  const query = pool.query.bind(pool);
  const captured: unknown[] = [];
  let calls = 0;
  const mock = t.mock.method(pool, "query", async (options: any, values: any) => {
    const text = typeof options === "string" ? options : options.sql;
    if (!matches(text)) return query(options, values);
    calls += 1;
    try { return await query(`SELECT ${privateError} FROM research_source_chunks LIMIT 1`); }
    catch (error) { captured.push(error); throw error; }
  });
  return { restore: () => mock.mock.restore(), calls: () => calls, error: () => captured[0] };
}

function hasCause(error: unknown, target: unknown): boolean {
  if (!target) return false;
  let current = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (current === target) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

test("SW15 anonymous and invalid-input guards run without database access or audit writes", async (t) => {
  const select = t.mock.method(db, "select", () => { throw new Error("unexpected database read"); });
  const insert = t.mock.method(db, "insert", () => { throw new Error("unexpected audit write"); });
  const fetcher = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected model request"); });
  await assert.rejects(caller(null).researchCorpora.chunks.search({ projectId: 1, query: privateQuery }), { code: "UNAUTHORIZED" });
  const owner = { id: 1, name: "synthetic", role: "user" as const };
  for (const input of [{ projectId: 0, query: privateQuery }, { projectId: 1, query: " " },
    { projectId: 1, query: privateQuery, limit: 51 }]) {
    await assert.rejects(caller(owner).researchCorpora.chunks.search(input), { code: "BAD_REQUEST" });
  }
  assert.equal(select.mock.callCount(), 0);
  assert.equal(insert.mock.callCount(), 0);
  assert.equal(fetcher.mock.callCount(), 0);
});

test("SW15 corpus search persists controlled outcomes in real isolated MySQL (protocol vectors, not semantic quality)",
  { skip: !enabled, timeout: 120_000 }, async (t) => {
  const { default: mysql } = await import("mysql2/promise");
  const cloneAdmin = await mysql.createConnection({ host: "127.0.0.1", port: 3307,
    user: "root", password: "test_root_password", timezone: "Z" });
  const databaseName = `sw15_corpus_audit_${randomUUID().replaceAll("-", "")}`;
  let isolatedPool: ReturnType<typeof mysql.createPool> | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await isolatedPool?.end();
      await cloneAdmin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
    } finally { await cloneAdmin.end(); }
  });
  await cloneAdmin.query(`CREATE DATABASE \`${databaseName}\``);
  for (const table of [schema.auditLogs, schema.users, schema.localUsers, schema.researchProjects, schema.projectMembers,
    schema.researchCorpora, schema.researchParserVersions, schema.researchSourceObjects, schema.researchSources,
    schema.sourceSnapshots, schema.researchCorpusSources, schema.researchIngestionJobs, schema.researchSourceChunks,
    schema.researchCorpusSourceHeads, schema.researchChunkEmbeddings, schema.researchIndexJobs, schema.researchParsedBlocks]) {
    const name = getTableName(table);
    await cloneAdmin.query(`CREATE TABLE \`${databaseName}\`.\`${name}\` LIKE subject_agent_test.\`${name}\``);
  }
  isolatedPool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: databaseName, timezone: "Z", connectionLimit: 4 });
  // Redirect only transport; all application SQL and audit persistence remain real.
  t.mock.method(pool, "query", isolatedPool.query.bind(isolatedPool));
  t.mock.method(pool, "execute", isolatedPool.execute.bind(isolatedPool));
  t.mock.method(pool, "getConnection", isolatedPool.getConnection.bind(isolatedPool));
  let allowedModelOrigin: string | undefined;
  const fetcher = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, allowedModelOrigin, "only the explicitly opened loopback protocol fixture may be called");
    return fetcher(input, init);
  });

  await t.test("keyword fallback persists actor, context, bounded count and scope; admin can read and export", async (st) => {
    const f = await fixture(st);
    const requestId = randomUUID();
    const before = await businessState(f);
    const result = await caller(f.owner, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery, limit: 1 });
    assert.equal(result.mode, "keyword_fallback");
    assert.equal(result.degradedReason, "not_configured");
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]!.originalFilename, privateFilename);
    assert.equal(result.items[0]!.sourceTitle, privateTitle);
    const row = await expectAudit(f, requestId, { mode: result.mode, resultCount: 1, limit: 1 });
    assert.deepEqual(await businessState(f), before);
    const admin = caller({ ...f.outsider, role: "admin" });
    const filters = { actorId: f.owner.id, action, targetType: "research_corpus", outcome: "success" as const };
    const listed = await admin.audit.list(filters);
    assert.ok(listed.items.some((item) => item.id === row.id && item.requestId === requestId));
    const csv = await admin.audit.export(filters);
    assert.ok(parseCsv(csv).some((item) => item["操作"] === action && item["请求标识"] === requestId));
    assertPrivateAbsent(csv);
    for (const role of ["user", "expert"] as const) {
      const denied = caller({ ...f.viewer, role });
      await assert.rejects(denied.audit.list(filters), { code: "FORBIDDEN" });
      await assert.rejects(denied.audit.export(filters), { code: "FORBIDDEN" });
    }
  });

  await t.test("project-wide empty result records zero, default limit and no invented corpus", async (st) => {
    const f = await fixture(st);
    const requestId = randomUUID();
    const result = await caller(f.viewer, requestId).researchCorpora.chunks.search({ projectId: f.projectId, query: "no-match-unique" });
    assert.equal(result.items.length, 0);
    await expectAudit(f, requestId, { actor: f.viewer, corpusId: null, mode: "keyword_fallback", resultCount: 0 });
  });

  await t.test("archived project viewer and expert retain current read access", async (st) => {
    const f = await fixture(st);
    await db.update(schema.researchProjects).set({ status: "archived" }).where(eq(schema.researchProjects.id, f.projectId));
    for (const role of ["user", "expert", "admin"] as const) {
      const actor = { ...f.viewer, role };
      const requestId = randomUUID();
      const result = await caller(actor, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery });
      await expectAudit(f, requestId, { actor, mode: result.mode, resultCount: 2 });
    }
  });

  await t.test("cross-user, absent project and foreign corpus reject before retrieval, model calls or audit writes", async (st) => {
    const f = await fixture(st);
    const other = await fixture(st);
    const before = await businessState(f);
    const otherBefore = await businessState(other);
    const query = pool.query.bind(pool);
    const businessQueries: string[] = [];
    let allowCorpusScopeCheck = false;
    const queryMock = st.mock.method(pool, "query", async (options: any, values: any) => {
      const text = typeof options === "string" ? options : options.sql;
      const accessCheck = /^select .* from `research_projects` inner join `project_members`/.test(text);
      const scopeCheck = allowCorpusScopeCheck && /^select .* from `research_corpora`/.test(text);
      if (!accessCheck && !scopeCheck) businessQueries.push(text);
      return query(options, values);
    });
    const fetcher = st.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected model request"); });
    const requests: string[] = [];
    for (const role of ["user", "expert", "admin"] as const) {
      const requestId = randomUUID(); requests.push(requestId);
      await assert.rejects(caller({ ...f.outsider, role }, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery }), { code: "NOT_FOUND" });
    }
    allowCorpusScopeCheck = true;
    for (const scope of [{ projectId: f.projectId, corpusId: other.corpusId },
      { projectId: f.projectId, corpusId: 2_147_000_001 }, { projectId: 2_147_000_001 }]) {
      const requestId = randomUUID(); requests.push(requestId);
      await assert.rejects(caller(f.owner, requestId).researchCorpora.chunks.search({ ...scope, query: privateQuery }), { code: "NOT_FOUND" });
    }
    assert.equal(businessQueries.length, 0);
    assert.equal(fetcher.mock.callCount(), 0);
    queryMock.mock.restore();
    assert.deepEqual(await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.requestId, requests)), []);
    assert.deepEqual(await businessState(f), before);
    assert.deepEqual(await businessState(other), otherBefore);
  });

  for (const phase of ["retrieval", "source_enrichment"] as const) {
    await t.test(`real MySQL ${phase} failure persists a controlled code and preserves its original cause`, async (st) => {
      const f = await fixture(st);
      const requestId = randomUUID();
      const fault = failSql(st, (text) => /from `research_source_chunks`/.test(text)
        && (phase === "retrieval" ? /locate\(/.test(text) : /original_filename/.test(text)));
      await assert.rejects(caller(f.owner, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery }),
        (error: unknown) => hasCause(error, fault.error()));
      assert.equal(fault.calls(), 1);
      fault.restore();
      const row = await expectAudit(f, requestId, { mode: phase === "retrieval" ? null : "keyword_fallback",
        resultCount: phase === "retrieval" ? null : 2, outcome: "failure", reason: "INTERNAL_SERVER_ERROR" });
      const filters = { actorId: f.owner.id, action, outcome: "failure" as const };
      const admin = caller({ ...f.outsider, role: "admin" });
      assert.ok((await admin.audit.list(filters)).items.some((item) => item.id === row.id));
      const csv = await admin.audit.export(filters);
      assert.ok(parseCsv(csv).some((item) => item["请求标识"] === requestId && item["原因"] === "INTERNAL_SERVER_ERROR"));
      assertPrivateAbsent(csv);
    });
  }

  for (const failBoth of [false, true]) {
    await t.test(`audit insert failure rejects successful retrieval (${failBoth ? "both writes fail" : "failure write recovers"})`, async (st) => {
      const f = await fixture(st);
      const requestId = randomUUID();
      let matches = 0;
      const fault = failSql(st, (text) => /insert into `audit_logs`/.test(text) && (++matches === 1 || failBoth));
      await assert.rejects(caller(f.owner, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery }),
        (error: unknown) => hasCause(error, fault.error()));
      fault.restore();
      if (failBoth) assert.deepEqual(await auditRows(requestId), []);
      else await expectAudit(f, requestId, { mode: "keyword_fallback", resultCount: 2,
        outcome: "failure", reason: "INTERNAL_SERVER_ERROR" });
      assert.equal(matches, 2);
    });
  }

  await t.test("intentional operation error retains its controlled tRPC code and original identity", async (st) => {
    const f = await fixture(st);
    const requestId = randomUUID();
    const original = new TRPCError({ code: "TIMEOUT", message: privateError });
    const select = db.select.bind(db);
    const selectMock = st.mock.method(db, "select", (fields?: any) => {
      if (fields?.sourceTitle) throw original;
      return select(fields);
    });
    await assert.rejects(caller(f.owner, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery }),
      (error: unknown) => error === original);
    selectMock.mock.restore();
    await expectAudit(f, requestId, { mode: "keyword_fallback", resultCount: 2, outcome: "failure", reason: "TIMEOUT" });
  });

  await t.test("failed retrieval plus failed audit preserves the original database cause", async (st) => {
    const f = await fixture(st);
    const requestId = randomUUID();
    const fault = failSql(st, (text) => /from `research_source_chunks`/.test(text) && /locate\(/.test(text));
    const insert = st.mock.method(db, "insert", () => { throw new Error("SW15_SECONDARY_AUDIT_FAILURE"); });
    await assert.rejects(caller(f.owner, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery }),
      (error: unknown) => hasCause(error, fault.error()));
    assert.equal(insert.mock.callCount(), 1);
    insert.mock.restore(); fault.restore();
    assert.deepEqual(await auditRows(requestId), []);
  });

  await t.test("loopback embedding success and failure audit actual hybrid/fallback mode, never semantic quality", async (st) => {
    const f = await fixture(st);
    let failProvider = false;
    let calls = 0;
    const server = createServer((request, response) => {
      request.resume(); calls += 1;
      assert.equal(request.url, "/v1/embeddings");
      response.writeHead(failProvider ? 503 : 200, { "content-type": "application/json" });
      response.end(failProvider ? JSON.stringify({ error: "SW15_PRIVATE_PROVIDER_BODY" })
        : JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
    });
    const previous = { ...process.env };
    st.after(async () => {
      for (const key of ["LLM_API_KEY", "LLM_BASE_URL", "RESEARCH_EMBED_MODEL", "RESEARCH_EMBED_MODEL_VERSION", "RESEARCH_EMBED_MAX_ATTEMPTS"]) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
      }
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address !== "string");
    allowedModelOrigin = `http://127.0.0.1:${address.port}`;
    process.env.LLM_API_KEY = privateKey;
    process.env.LLM_BASE_URL = `${allowedModelOrigin}/v1`;
    process.env.RESEARCH_EMBED_MODEL = privateModel;
    process.env.RESEARCH_EMBED_MODEL_VERSION = "protocol-fixture-v1";
    process.env.RESEARCH_EMBED_MAX_ATTEMPTS = "1";
    const config = resolveResearchEmbeddingConfig(); assert.ok(config);
    const chunks = await db.select().from(schema.researchSourceChunks).where(eq(schema.researchSourceChunks.projectId, f.projectId));
    await db.insert(schema.researchChunkEmbeddings).values(chunks.map((chunk) => ({
      publicId: randomUUID(), projectId: f.projectId, corpusSourceId: f.source.corpusSourceId,
      snapshotId: f.source.snapshotId, ingestionJobId: f.source.ingestionJobId, chunkId: chunk.id,
      provider: config.provider, model: config.model, modelVersion: config.modelVersion,
      spaceHash: researchEmbeddingSpaceHash(config), dimensions: 3, inputHash: chunk.contentHash,
      embedding: [1, 0, 0], status: "ready" as const
    })));
    const before = await businessState(f);
    for (const mode of ["hybrid", "keyword_fallback"] as const) {
      failProvider = mode === "keyword_fallback";
      const requestId = randomUUID();
      const result = await caller(f.owner, requestId).researchCorpora.chunks.search({ ...f.scope, query: privateQuery });
      assert.equal(result.mode, mode);
      assert.equal(result.items.length, 2);
      if (failProvider) assert.equal(result.degradedReason, "server_error");
      else assert.ok(result.items.some((item) => item.vectorRank !== null));
      await expectAudit(f, requestId, { mode, resultCount: 2 });
    }
    assert.equal(calls, 2);
    assert.deepEqual(await businessState(f), before);
  });
});
