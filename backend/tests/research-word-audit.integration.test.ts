import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { Hono } from "hono";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { ResearchWordJobRow } from "../src/lib/research-word-store.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Word audit integration requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
const MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
const PRIVATE = {
  body: "WORD_AUDIT_PRIVATE_BODY", title: "WORD_AUDIT_PRIVATE_TITLE",
  filename: "WORD_AUDIT_PRIVATE_FILENAME.docx", error: "WORD_AUDIT_PRIVATE_SQL_ERROR",
  key: "WORD_AUDIT_PRIVATE_KEY", requestKey: "WORD_AUDIT_PRIVATE_REQUEST_KEY"
};
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function privateAbsent(value: unknown) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const sentinel of Object.values(PRIVATE)) {
    assert.equal(serialized.includes(sentinel), false, "private fixture material must not escape");
  }
  assert.doesNotMatch(serialized, /sha256\/[0-9a-f]{2}\/|mysql:\/\/|Bearer |SELECT WORD_AUDIT/i);
}

function safeMetadata(value: unknown) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert.doesNotMatch(key, /content|body|title|filename|object.?key|storage|hash|secret|token|password|request.?key|input.?key|api.?key|error.?message|stack|trace/i);
    assert.ok(["projectId", "manuscriptId", "revisionId", "attempt", "requestedBy", "status",
      "versionNo", "pageCount", "byteSize"].includes(key), "audit metadata must use the agreed allowlist");
    if (key === "status") assert.ok(["queued", "running", "completed", "failed", "cancelled"].includes(String(child)));
    else assert.ok(typeof child === "number" && Number.isSafeInteger(child) && child >= 0);
  }
}

test("SW15 Word lifecycle audit uses real transactions in a private MySQL clone", {
  skip: !enabled, timeout: 120_000
}, async (t) => {
  const environment: Record<string, string> = {
    NODE_ENV: "production", TRUST_PROXY_CLIENT_IP: "false",
    RESEARCH_OBJECT_STORE_DIR: `/tmp/word-audit-unused-${randomUUID()}`,
    LLM_API_KEY: "", LLM_BASE_URL: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "",
    OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CLAUDE_API_KEY: "", DEEPSEEK_API_KEY: "",
    DEEPSEEK_BASE_URL: "", REDIS_URL: "", WEB_SEARCH_ENDPOINT: "",
    RESEARCH_WORD_GENERATOR_VERSION: "", RESEARCH_WORD_PRESET_VERSION: "",
    RESEARCH_WORD_SCHEMA_VERSION: "", RESEARCH_WORD_EQUATION_POLICY: "",
    RESEARCH_WORD_TOOLCHAIN_VERSION: "", RESEARCH_WORD_MAX_ATTEMPTS: "2"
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
  const cloneName = `word_audit_${randomUUID().replaceAll("-", "")}`;
  let cloneAdmin: mysql.Connection | undefined;
  let clonePool: mysql.Pool | undefined;
  t.after(async () => {
    const externalCalls = external.mock.callCount();
    t.mock.restoreAll();
    try {
      await clonePool?.end();
      if (cloneAdmin) {
        await cloneAdmin.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await cloneAdmin.query(
          "select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, [], "this run's private clone must be absent after cleanup");
        t.diagnostic("CLEANUP private clone absent; fixture residual rows 0; object directory writes 0");
      }
    } finally {
      await cloneAdmin?.end();
      await client.pool.end();
    }
    assert.equal(externalCalls, 0, "no model or public HTTP calls are permitted");
  });
  cloneAdmin = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
  await cloneAdmin.query(`create database \`${cloneName}\``);
  const tables = ["audit_logs", "users", "local_users", "research_projects", "project_members",
    "research_manuscripts", "manuscript_revisions", "manuscript_sections", "research_word_artifacts",
    "research_word_jobs", "research_word_artifact_versions"];
  for (const table of tables) {
    await cloneAdmin.query(`create table \`${cloneName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  clonePool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  let rejectAudit = false;
  let injectedFailures = 0;
  let beforeAuditInsert: (() => Promise<void>) | undefined;
  const statements: string[] = [];
  const queryText = (options: string | { sql: string }) => typeof options === "string" ? options : options.sql;
  const record = (options: string | { sql: string }) => {
    const sql = queryText(options);
    assert.doesNotMatch(sql, /\bsubject_agent_test\b/i, "application SQL must stay in the private clone");
    statements.push(sql);
    return sql;
  };
  const intercept = (query: (...args: any[]) => Promise<any>) => async (options: any, values: any) => {
    const sql = record(options);
    if (/^insert into `?audit_logs`?/i.test(sql)) await beforeAuditInsert?.();
    if (rejectAudit && /^insert into `?audit_logs`?/i.test(sql)) {
      injectedFailures += 1;
      // Real MySQL failure on the same connection, without DDL or a fabricated audit sink.
      return query(`select ${PRIVATE.error} from audit_logs limit 1`);
    }
    return query(options, values);
  };
  t.mock.method(clonePool, "query", intercept(clonePool.query.bind(clonePool)));
  const acquire = clonePool.getConnection.bind(clonePool);
  const wrapped = new WeakSet<mysql.PoolConnection>();
  t.mock.method(clonePool, "getConnection", async () => {
    const connection = await acquire();
    if (!wrapped.has(connection)) {
      wrapped.add(connection);
      t.mock.method(connection, "query", intercept(connection.query.bind(connection)));
      t.mock.method(connection, "execute", () => { throw new Error("Unexpected untracked SQL execution"); });
    }
    return connection;
  });
  t.mock.method(client.pool, "query", clonePool.query.bind(clonePool));
  t.mock.method(client.pool, "getConnection", clonePool.getConnection.bind(clonePool));
  t.mock.method(client.pool, "execute", () => { throw new Error("Unexpected untracked SQL execution"); });
  const db = drizzle(clonePool, { schema, mode: "default" });
  const [selected] = await clonePool.query<mysql.RowDataPacket[]>("select database() as name");
  assert.equal(selected[0]!.name, cloneName);
  const store = await import("../src/lib/research-word-store.ts");
  const sectionsLib = await import("../src/lib/manuscript-sections.ts");
  const wordExport = await import("../src/lib/research-word-export.ts");
  const { researchWordArtifactsRouter } = await import("../src/api/research-word-artifacts.ts");
  const { auditRouter } = await import("../src/api/audit.ts");
  const { parseCsv } = await import("../src/lib/csv-parser.ts");
  const trpc = await import("../src/trpc.ts");
  const honoAccess = await import("../src/hono-access.ts");
  const downloadApi = await import("../src/api/research-word-download.ts");
  const { signToken } = await import("../src/api/auth.ts");
  const api = trpc.router({ researchWordArtifacts: researchWordArtifactsRouter, audit: auditRouter });
  const actors: Array<{ id: number; name: string; role: "user" | "admin" }> = [];
  for (let index = 0; index < 4; index += 1) {
    const role = index === 3 ? "admin" : "user";
    const [row] = await db.insert(schema.users).values({ name: "Word audit fixture",
      email: `word-audit-${index}@example.invalid`, role });
    actors.push({ id: Number(row.insertId), name: "Word audit fixture", role });
  }
  const [owner, viewer, outsider, admin] = actors as [typeof actors[number], typeof actors[number], typeof actors[number], typeof actors[number]];
  const tokens = new Map<number, string>();
  for (const actor of actors) tokens.set(actor.id, await signToken(actor.id, actor.role, actor.name, 1, "oauth"));
  const ipHash = hash("synthetic-client-address");
  const caller = (actor: typeof owner | null, requestId = randomUUID()) => api.createCaller({
    user: actor, authMethod: actor ? "oauth" : null, requestId, clientAddressHash: ipHash
  });
  const audits = () => db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id);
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
    audits: await audits()
  });
  async function addedAudit(before: Awaited<ReturnType<typeof audits>>, outcome: "success" | "failure",
    event: "export_requested" | "export_completed" | "export_failed" | "export_retry_scheduled"
      | "export_retried" | "export_cancelled" | "download", target: number | string) {
    const added = (await audits()).filter(row => !before.some(old => old.id === row.id));
    assert.equal(added.length, 1, "one accepted lifecycle transition must persist one audit");
    const row = added[0]!;
    assert.equal(row.outcome, outcome);
    assert.equal(row.action, `research_word.${event}`);
    assert.equal(row.targetType, event === "download" ? "research_word_version" : "research_word_job");
    assert.equal(row.targetId, String(target));
    assert.equal(row.beforeValue, null);
    if (["export_completed", "export_failed", "export_retry_scheduled"].includes(event)) {
      assert.equal(row.actorId, null);
      assert.equal(row.actorRole, "system");
      assert.equal(row.requestId, null);
      assert.equal(row.ipHash, null);
    }
    privateAbsent(row);
    safeMetadata(row.beforeValue);
    safeMetadata(row.afterValue);
    if (row.reason !== null) assert.match(row.reason, /^[a-z][a-z0-9_]{0,79}$/);
    return row;
  }
  async function rollback(operation: () => Promise<unknown>) {
    const before = await snapshot();
    const failureCount = injectedFailures;
    rejectAudit = true;
    try { await assert.rejects(operation); }
    finally { rejectAudit = false; }
    assert.equal(injectedFailures, failureCount + 1, "the real audit INSERT must reach the injected SQL failure");
    assert.deepEqual(await snapshot(), before, "audit failure must roll back all business state");
  }
  async function fixture(st: TestContext) {
    st.after(async () => {
      rejectAudit = false;
      beforeAuditInsert = undefined;
      for (const table of ["audit_logs", "research_word_artifact_versions", "research_word_jobs",
        "research_word_artifacts", "manuscript_sections", "manuscript_revisions", "research_manuscripts",
        "project_members", "research_projects"]) {
        await clonePool!.query(`delete from \`${table}\``);
        const [rows] = await clonePool!.query<mysql.RowDataPacket[]>(`select count(*) as n from \`${table}\``);
        assert.equal(Number(rows[0]!.n), 0, "private fixture cleanup must leave zero rows");
      }
    });
    const [project] = await db.insert(schema.researchProjects).values({ ownerId: owner.id, title: PRIVATE.title });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values([
      { projectId, userId: owner.id, role: "owner" }, { projectId, userId: viewer.id, role: "viewer" }
    ]);
    const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: PRIVATE.title, createdBy: owner.id });
    const manuscriptId = Number(manuscript.insertId);
    const sections = sectionsLib.normalizeManuscriptSections([{ heading: "Body", level: 1, content: PRIVATE.body }]);
    const contentHash = sectionsLib.manuscriptContentHash(sections);
    const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
      contentHash, idempotencyKey: randomUUID(), createdBy: owner.id });
    const revisionId = Number(revision.insertId);
    await db.insert(schema.manuscriptSections).values(sections.map(section => ({ ...section, projectId, manuscriptId, revisionId })));
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId })
      .where(eq(schema.researchManuscripts.id, manuscriptId));
    return { projectId, manuscriptId, revisionId, contentHash };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const request = (f: Fixture) => ({ projectId: f.projectId, manuscriptId: f.manuscriptId,
    revisionId: f.revisionId, requestKey: PRIVATE.requestKey });
  async function queued(f: Fixture) {
    return (await store.createOrReuseWordExportJob({ ...request(f), createdBy: owner.id })).job;
  }
  async function running(f: Fixture) {
    const job = await queued(f);
    const claimed = await store.claimNextWordExportJob("word-audit-worker", 600_000);
    assert.equal(claimed?.id, job.id);
    return claimed!;
  }
  function publication(f: Fixture, job: ResearchWordJobRow) {
    const generated = wordExport.generateResearchWordExport({ revision: {
      projectPublicId: randomUUID(), manuscriptPublicId: randomUUID(), revisionPublicId: randomUUID(),
      revisionNumber: 1, revisionContentHash: f.contentHash, title: PRIVATE.title,
      sections: [{ sectionKey: "body", heading: "Body", level: 1, sortOrder: 0,
        blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: PRIVATE.body }] }] }]
    }, references: [], provenance: { pipelineVersion: "word-audit-fixture-v1", sourceSnapshotHashes: [] } });
    const sha256 = hash(generated.bytes);
    return { bytes: generated.bytes, input: {
      jobId: job.id, owner: job.leaseOwner!, expectedVersion: job.version,
      stored: { sha256, objectKey: `sha256/${sha256.slice(0, 2)}/${sha256}`, byteSize: generated.bytes.length,
        mimeType: MIME, detectedFormat: "docx" as const, originalFilename: PRIVATE.filename, created: true },
      manifest: { semanticContentHash: f.contentHash, packageSha256: sha256, generatorVersion: job.generatorVersion,
        styleTokenVersion: job.presetVersion, schemaVersion: job.schemaVersion, equationPolicy: job.equationPolicy },
      // Audit transaction tests supply deterministic gate results; they do not claim LibreOffice acceptance.
      gates: { package: { status: "passed" as const, resultHash: hash("package") },
        reopen: { status: "passed" as const, resultHash: hash("reopen") },
        render: { status: "passed" as const, resultHash: hash("render"), pageCount: 1, warningCount: 0 } }
    } };
  }
  function appFor(read: (key: string) => Promise<Buffer>) {
    const app = new Hono();
    honoAccess.registerHonoRoute(app, "researchWordDownload", downloadApi.createDownloadResearchWordArtifact({ objectStore: { read } }));
    app.all("/trpc/*", c => fetchRequestHandler({ endpoint: "/trpc", req: c.req.raw, router: api, createContext: trpc.createContext }));
    app.onError((_error, c) => c.json({ ok: false, message: "Request unavailable" }, 500));
    return app;
  }
  const headers = (actor: typeof owner | null, requestId = randomUUID()) => ({
    "content-type": "application/json", "x-request-id": requestId,
    ...(actor ? { cookie: `subject_agent_oauth_session=${encodeURIComponent(tokens.get(actor.id)!)}` } : {})
  });
  const downloadUrl = (f: Fixture, publicId: string) =>
    `http://localhost/api/research-word/versions/${publicId}/download?projectId=${f.projectId}`;

  await t.test("new export is audited once; same-key replay and input reuse create no extra event", async st => {
    const f = await fixture(st);
    const requestId = randomUUID();
    const before = await audits();
    const result = await caller(owner, requestId).researchWordArtifacts.createExport(request(f));
    assert.equal(result.reused, false);
    const job = await store.findWordJobByPublicId(f.projectId, result.item.publicId);
    assert.ok(job);
    const row = await addedAudit(before, "success", "export_requested", job.id);
    assert.equal(row.actorId, owner.id);
    assert.equal(row.actorRole, owner.role);
    assert.equal(row.requestId, requestId);
    assert.equal(row.ipHash, ipHash);
    const committed = await snapshot();
    const replay = await caller(owner).researchWordArtifacts.createExport(request(f));
    const reused = await caller(owner).researchWordArtifacts.createExport({ ...request(f), requestKey: randomUUID() });
    assert.equal(replay.idempotent, true);
    assert.equal(reused.reused, true);
    assert.equal(replay.item.publicId, result.item.publicId);
    assert.equal(reused.item.publicId, result.item.publicId);
    assert.deepEqual(await snapshot(), committed);
    const filters = { action: row.action, targetType: row.targetType, actorId: owner.id };
    const listed = await caller(admin).audit.list(filters);
    assert.ok(listed.items.some(item => item.id === row.id));
    const csv = await caller(admin).audit.export(filters);
    assert.ok(parseCsv(csv).some(item => item["请求标识"] === requestId));
    privateAbsent(csv);
    await assert.rejects(caller(viewer).audit.list(filters), { code: "FORBIDDEN" });
    await assert.rejects(caller(viewer).audit.export(filters), { code: "FORBIDDEN" });
  });

  await t.test("audit INSERT failure atomically rolls back new job and artifact; HTTP error is safe", async st => {
    const f = await fixture(st);
    await rollback(() => caller(owner).researchWordArtifacts.createExport(request(f)));
    const before = await snapshot();
    rejectAudit = true;
    try {
      const response = await appFor(async () => { throw new Error("unexpected object read"); }).request(
        "http://localhost/trpc/researchWordArtifacts.createExport", {
          method: "POST", headers: headers(owner), body: JSON.stringify(request(f))
        });
      assert.equal(response.status, 500);
      privateAbsent(await response.text());
    } finally { rejectAudit = false; }
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("concurrent export requests share one job and one requested audit", async st => {
    const f = await fixture(st);
    const before = await audits();
    const results = await Promise.all([caller(owner).researchWordArtifacts.createExport(request(f)),
      caller(owner).researchWordArtifacts.createExport(request(f))]);
    assert.equal(results[0]!.item.publicId, results[1]!.item.publicId);
    assert.deepEqual(results.map(result => result.idempotent).sort(), [false, true]);
    const job = await store.findWordJobByPublicId(f.projectId, results[0]!.item.publicId);
    assert.ok(job);
    await addedAudit(before, "success", "export_requested", job.id);
    assert.equal((await snapshot()).jobs.length, 1);
  });

  await t.test("anonymous, viewer and outsiders cannot create jobs or audit events", async st => {
    const f = await fixture(st);
    const before = await snapshot();
    const start = statements.length;
    for (const [actor, code] of [[null, "UNAUTHORIZED"], [viewer, "FORBIDDEN"], [outsider, "NOT_FOUND"], [admin, "NOT_FOUND"]] as const) {
      await assert.rejects(caller(actor).researchWordArtifacts.createExport(request(f)), { code });
    }
    assert.deepEqual(statements.slice(start).filter(sql => /^(insert|update|delete|replace)\b/i.test(sql)), []);
    assert.deepEqual(await snapshot(), before);
  });

  for (const mode of ["direct", "reserved"] as const) {
    await t.test(`${mode} ready publication and success audit commit together exactly once`, async st => {
      const f = await fixture(st);
      const job = await running(f);
      const { input } = publication(f, job);
      const before = await audits();
      const reserved = mode === "reserved" ? await store.reserveWordExportObject(input) : null;
      if (reserved) {
        assert.equal(reserved.status, "invalidated");
        assert.deepEqual(await audits(), before, "reservation alone is not successful publication");
        assert.deepEqual(await store.listWordArtifactVersions(f), []);
      }
      const publish = () => reserved
        ? store.finalizeReservedWordExport({ ...input, versionId: reserved.id })
        : store.completeWordExportJob(input);
      const version = await publish();
      assert.equal(version.status, "ready");
      assert.equal((await readJob(job.id)).status, "completed");
      const row = await addedAudit(before, "success", "export_completed", job.id);
      assert.deepEqual(row.afterValue, { projectId: f.projectId, manuscriptId: f.manuscriptId,
        revisionId: f.revisionId, requestedBy: owner.id, attempt: job.attempt, status: "completed",
        versionNo: version.versionNo, pageCount: version.pageCount, byteSize: version.byteSize });
      assert.equal(row.actorRole, "system");
      assert.equal(row.actorId, null);
      const committed = await snapshot();
      await assert.rejects(publish, { category: "stale" });
      assert.deepEqual(await snapshot(), committed);
    });
    await t.test(`${mode} publication rolls back ready version, job and artifact if audit fails`, async st => {
      const f = await fixture(st);
      const job = await running(f);
      const { input } = publication(f, job);
      const reserved = mode === "reserved" ? await store.reserveWordExportObject(input) : null;
      await rollback(() => reserved
        ? store.finalizeReservedWordExport({ ...input, versionId: reserved.id })
        : store.completeWordExportJob(input));
    });
    for (const invalidation of ["stale", "lease_owner", "cancelled", "revoked"] as const) {
      await t.test(`${mode} ${invalidation} worker cannot publish or emit success`, async st => {
        const f = await fixture(st);
        const job = await running(f);
        const { input } = publication(f, job);
        const reserved = mode === "reserved" ? await store.reserveWordExportObject(input) : null;
        if (invalidation === "stale") input.expectedVersion -= 1;
        if (invalidation === "lease_owner") input.owner = "previous-worker";
        if (invalidation === "cancelled") assert.equal(await store.cancelWordJob({ projectId: f.projectId,
          jobId: job.id, expectedVersion: job.version, requestedBy: owner.id }), true);
        if (invalidation === "revoked") await db.delete(schema.projectMembers)
          .where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, owner.id)));
        const before = await snapshot();
        await assert.rejects(() => reserved
          ? store.finalizeReservedWordExport({ ...input, versionId: reserved.id })
          : store.completeWordExportJob(input), { category: "stale" });
        assert.deepEqual(await snapshot(), before);
      });
    }
  }

  for (const reason of ["exhausted", "toolchain"] as const) {
    for (const failAudit of [false, true]) {
      await t.test(`${reason} recovery ${failAudit ? "rolls back on audit failure" : "records one controlled terminal failure"}`, async st => {
        const f = await fixture(st);
        const job = await queued(f);
        await db.update(schema.researchWordJobs).set(reason === "exhausted"
          ? { status: "running", attempt: job.maxAttempts, leaseOwner: "expired-worker", leaseExpiresAt: new Date(0) }
          : { generatorVersion: "ooxml-academic-v1" }).where(eq(schema.researchWordJobs.id, job.id));
        const poll = () => store.claimNextWordExportJob("word-audit-recovery");
        if (failAudit) { await rollback(poll); return; }
        const before = await audits();
        assert.equal(await poll(), null);
        const terminal = await readJob(job.id);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.errorCode, reason === "exhausted" ? "max_attempts" : "word_toolchain_changed");
        const row = await addedAudit(before, "failure", "export_failed", job.id);
        assert.equal(row.actorRole, "system");
        assert.equal(row.reason, terminal.errorCode);
        const committed = await snapshot();
        assert.equal(await poll(), null);
        assert.deepEqual(await snapshot(), committed);
      });
    }
  }

  for (const retryable of [false, true]) {
    await t.test(`${retryable ? "automatic retry" : "terminal worker failure"} is audited, redacted and atomic`, async st => {
      const f = await fixture(st);
      const job = await running(f);
      const fail = () => store.failWordJob({ jobId: job.id, owner: job.leaseOwner!,
        errorCode: `${PRIVATE.error} ${PRIVATE.key}`, retryable });
      await rollback(fail);
      const before = await audits();
      assert.equal(await fail(), retryable ? "retry_scheduled" : "failed");
      const row = await addedAudit(before, "failure", retryable ? "export_retry_scheduled" : "export_failed", job.id);
      assert.equal(row.actorRole, "system");
      assert.equal(row.reason, "word_internal_error");
      assert.equal((await readJob(job.id)).errorCode, "word_internal_error");
      const committed = await snapshot();
      assert.equal(await fail(), "lease_lost");
      assert.deepEqual(await snapshot(), committed);
      const dto = await caller(owner).researchWordArtifacts.byJobId({ projectId: f.projectId, jobPublicId: job.publicId });
      privateAbsent(dto);
    });
  }

  await t.test("manual retry is atomic, correlates its actor and request, and rejects stale replay", async st => {
    const f = await fixture(st);
    const job = await running(f);
    await store.failWordJob({ jobId: job.id, owner: job.leaseOwner!, errorCode: "render_failed", retryable: false });
    const terminal = await readJob(job.id);
    const requestId = randomUUID();
    const retry = () => caller(owner, requestId).researchWordArtifacts.retry({ projectId: f.projectId,
      jobPublicId: job.publicId, expectedVersion: terminal.version });
    await rollback(retry);
    const before = await audits();
    await retry();
    assert.equal((await readJob(job.id)).status, "queued");
    const row = await addedAudit(before, "success", "export_retried", job.id);
    assert.equal((await readJob(job.id)).attempt, 0);
    assert.equal((row.afterValue as { attempt: number }).attempt, (await readJob(job.id)).attempt);
    assert.equal(row.actorId, owner.id);
    assert.equal(row.requestId, requestId);
    assert.equal(row.ipHash, ipHash);
    const committed = await snapshot();
    await assert.rejects(retry, { code: "CONFLICT" });
    assert.deepEqual(await snapshot(), committed);
  });

  await t.test("authorized download audits only verified real DOCX bytes; anonymous and outsiders leave no trace", async st => {
    const f = await fixture(st);
    const job = await running(f);
    const { input, bytes } = publication(f, job);
    const version = await store.completeWordExportJob(input);
    let reads = 0;
    const app = appFor(async key => { reads += 1; assert.equal(key, input.stored.objectKey); return bytes; });
    const url = downloadUrl(f, version.publicId);
    const before = await snapshot();
    for (const [actor, status] of [[null, 401], [outsider, 404], [admin, 404]] as const) {
      const response = await app.request(url, { headers: headers(actor) });
      assert.equal(response.status, status);
      privateAbsent(await response.text());
    }
    assert.equal(reads, 0);
    assert.deepEqual(await snapshot(), before);
    const requestId = randomUUID();
    const response = await app.request(url, { headers: headers(viewer, requestId) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), MIME);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const row = await addedAudit(before.audits, "success", "download", version.publicId);
    assert.equal(row.actorId, viewer.id);
    assert.equal(row.requestId, requestId);
    assert.equal(row.ipHash, null, "in-process requests have no trusted proxy address");
  });

  for (const failure of ["wrong_size", "wrong_digest", "read_error", "revoked", "audit_error"] as const) {
    await t.test(`${failure} download fails closed with no successful audit or leaked content`, async st => {
      const f = await fixture(st);
      const job = await running(f);
      const { input, bytes } = publication(f, job);
      const version = await store.completeWordExportJob(input);
      const before = await snapshot();
      const app = appFor(async () => {
        if (failure === "read_error") throw new Error(`${PRIVATE.error} ${PRIVATE.filename} ${input.stored.objectKey}`);
        if (failure === "revoked") await db.delete(schema.projectMembers)
          .where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, viewer.id)));
        if (failure === "wrong_size") return bytes.subarray(1);
        if (failure === "wrong_digest") { const corrupt = Buffer.from(bytes); corrupt[0] ^= 1; return corrupt; }
        return bytes;
      });
      rejectAudit = failure === "audit_error";
      let response: Response;
      try { response = await app.request(downloadUrl(f, version.publicId), { headers: headers(viewer) }); }
      finally { rejectAudit = false; }
      assert.equal(response.status, failure === "revoked" ? 404 : failure.startsWith("wrong_") ? 409 : 503);
      assert.notEqual(response.headers.get("content-type"), MIME);
      assert.equal(response.headers.get("content-disposition"), null);
      const body = await response.json();
      privateAbsent(body);
      assert.deepEqual(body, { ok: false, message: failure === "revoked" ? "Word 产物不存在" : "Word 产物暂不可下载" });
      const after = await snapshot();
      assert.deepEqual({ ...after, audits: before.audits }, before);
      if (failure === "audit_error" || failure === "revoked") assert.deepEqual(after.audits, before.audits);
      else {
        const row = await addedAudit(before.audits, "failure", "download", version.publicId);
        assert.equal(row.actorId, viewer.id);
        assert.equal(row.reason, failure === "read_error" ? "object_unavailable" : "integrity_mismatch");
      }
    });
  }

  await t.test("export actor role comes from the actual database user, not a caller snapshot", async st => {
    const f = await fixture(st);
    await db.update(schema.users).set({ role: "expert" }).where(eq(schema.users.id, owner.id));
    st.after(() => db.update(schema.users).set({ role: owner.role }).where(eq(schema.users.id, owner.id)));
    const before = await audits();
    const result = await caller(owner).researchWordArtifacts.createExport(request(f));
    const job = await store.findWordJobByPublicId(f.projectId, result.item.publicId);
    assert.ok(job);
    const row = await addedAudit(before, "success", "export_requested", job.id);
    assert.equal(row.actorId, owner.id);
    assert.equal(row.actorRole, "expert");
  });

  for (const command of ["cancel", "retry"] as const) {
    await t.test(`${command} records the acting editor and preserves requestedBy; rejected CAS has no event`, async st => {
      const f = await fixture(st);
      await db.insert(schema.projectMembers).values({ projectId: f.projectId, userId: admin.id, role: "editor" });
      let job = await running(f);
      if (command === "retry") {
        await store.failWordJob({ jobId: job.id, owner: job.leaseOwner!, errorCode: "word_render_page_count_invalid", retryable: false });
        job = await readJob(job.id);
      }
      const input = { projectId: f.projectId, jobPublicId: job.publicId, expectedVersion: job.version };
      const beforeDenied = await snapshot();
      for (const actor of [viewer, outsider]) await assert.rejects(() => caller(actor).researchWordArtifacts[command](input));
      await assert.rejects(() => caller(admin).researchWordArtifacts[command]({ ...input, expectedVersion: job.version + 1 }), { code: "CONFLICT" });
      assert.deepEqual(await snapshot(), beforeDenied);
      const requestId = randomUUID();
      const perform = () => caller(admin, requestId).researchWordArtifacts[command](input);
      await rollback(perform);
      const before = await audits();
      await perform();
      const row = await addedAudit(before, "success", command === "cancel" ? "export_cancelled" : "export_retried", job.id);
      assert.equal(row.actorId, admin.id);
      assert.equal(row.actorRole, "admin");
      assert.equal(row.requestId, requestId);
      assert.equal(row.ipHash, ipHash);
      assert.equal((row.afterValue as { requestedBy: number }).requestedBy, owner.id);
      if (command === "retry") {
        assert.equal((await readJob(job.id)).attempt, 0);
        assert.equal((row.afterValue as { attempt: number }).attempt, 0);
      }
      const committed = await snapshot();
      await assert.rejects(perform, { code: "CONFLICT" });
      assert.deepEqual(await snapshot(), committed);
    });
  }

  await t.test("import creation, worker failure, retry and cancellation do not emit export events", async st => {
    const f = await fixture(st);
    const job = await running(f);
    const { input } = publication(f, job);
    const before = await audits();
    const imported = await store.createOrReuseWordImportJob({ ...request(f), requestKey: randomUUID(),
      createdBy: owner.id, stored: input.stored });
    const claimed = await store.claimNextWordImportJob("word-audit-import", 600_000);
    assert.equal(claimed?.id, imported.job.id);
    assert.equal(await store.failWordJob({ jobId: claimed!.id, owner: claimed!.leaseOwner!,
      errorCode: "word_import_no_sections", retryable: false }), "failed");
    const failed = await readJob(imported.job.id);
    assert.equal(await store.retryWordJob({ projectId: f.projectId, jobId: failed.id,
      expectedVersion: failed.version, requestedBy: owner.id }), true);
    const retried = await readJob(failed.id);
    assert.equal(await store.cancelWordJob({ projectId: f.projectId, jobId: retried.id,
      expectedVersion: retried.version, requestedBy: owner.id }), true);
    assert.deepEqual(await audits(), before);
  });

  for (const fault of ["read_error", "corrupt"] as const) {
    await t.test(`${fault} plus audit failure produces one attempted audit and fixed 503`, async st => {
      const f = await fixture(st);
      const job = await running(f);
      const { input, bytes } = publication(f, job);
      const version = await store.completeWordExportJob(input);
      const app = appFor(async () => {
        if (fault === "read_error") throw new Error(PRIVATE.error);
        return bytes.subarray(1);
      });
      const before = await snapshot();
      const failureCount = injectedFailures;
      rejectAudit = true;
      let response: Response;
      try { response = await app.request(downloadUrl(f, version.publicId), { headers: headers(viewer) }); }
      finally { rejectAudit = false; }
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, message: "Word 产物暂不可下载" });
      assert.equal(injectedFailures, failureCount + 1, "audit failure must not trigger a second failure audit");
      assert.deepEqual(await snapshot(), before);
    });
    await t.test(`${fault} after revocation produces 404 and no failure audit`, async st => {
      const f = await fixture(st);
      const job = await running(f);
      const { input, bytes } = publication(f, job);
      const version = await store.completeWordExportJob(input);
      const before = await audits();
      const app = appFor(async () => {
        await db.delete(schema.projectMembers)
          .where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, viewer.id)));
        if (fault === "read_error") throw new Error(PRIVATE.error);
        return bytes.subarray(1);
      });
      const response = await app.request(downloadUrl(f, version.publicId), { headers: headers(viewer) });
      assert.equal(response.status, 404);
      privateAbsent(await response.text());
      assert.deepEqual(await audits(), before);
    });
  }

  await t.test("download helper rejects actor mismatch and every expected-object mismatch without audit", async st => {
    const f = await fixture(st);
    const job = await running(f);
    const { input } = publication(f, job);
    const version = await store.completeWordExportJob(input);
    const scope = { projectId: f.projectId, versionPublicId: version.publicId, userId: viewer.id };
    const expected = await store.resolveAuthorizedWordDownload(scope);
    assert.ok(expected);
    const before = await snapshot();
    assert.equal(await store.auditAuthorizedWordDownload({ ...scope, expected, actor: outsider }), false);
    for (const changed of [{ objectKey: "sha256/00/invalid" }, { sha256: hash("different") },
      { byteSize: expected.byteSize + 1 }, { mimeType: "text/plain" }, { filename: "other.docx" }]) {
      assert.equal(await store.auditAuthorizedWordDownload({ ...scope, expected: { ...expected, ...changed }, actor: viewer }), false);
    }
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("HEAD cannot perform a download, read object bytes, or emit an audit", async st => {
    const f = await fixture(st);
    const job = await running(f);
    const { input, bytes } = publication(f, job);
    const version = await store.completeWordExportJob(input);
    let reads = 0;
    const app = appFor(async () => { reads += 1; return bytes; });
    const before = await snapshot();
    const response = await app.request(downloadUrl(f, version.publicId), { method: "HEAD", headers: headers(viewer) });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET");
    assert.equal(response.headers.get("content-disposition"), null);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
    assert.equal(reads, 0);
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("download shared authorization locks serialize a concurrent member removal", async st => {
    const f = await fixture(st);
    const job = await running(f);
    const { input, bytes } = publication(f, job);
    const version = await store.completeWordExportJob(input);
    const before = await audits();
    const contender = await clonePool!.getConnection();
    await contender.query("set session innodb_lock_wait_timeout = 1");
    let lockTimeout = false;
    beforeAuditInsert = async () => {
      beforeAuditInsert = undefined;
      // The audit INSERT is reached only after the real authorization SELECT FOR SHARE.
      await assert.rejects(async () => {
        try { await contender.query("delete from project_members where project_id = ? and user_id = ?", [f.projectId, viewer.id]); }
        catch (error) { lockTimeout = (error as { code?: string }).code === "ER_LOCK_WAIT_TIMEOUT"; throw error; }
      }, { code: "ER_LOCK_WAIT_TIMEOUT" });
    };
    try {
      const response = await appFor(async () => bytes).request(downloadUrl(f, version.publicId), { headers: headers(viewer) });
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      assert.equal(lockTimeout, true, "membership removal must block until the audit transaction commits");
      await addedAudit(before, "success", "download", version.publicId);
      await contender.query("delete from project_members where project_id = ? and user_id = ?", [f.projectId, viewer.id]);
      assert.equal(await store.resolveAuthorizedWordDownload({ projectId: f.projectId,
        versionPublicId: version.publicId, userId: viewer.id }), null);
    } finally { beforeAuditInsert = undefined; contender.release(); }
  });
});
