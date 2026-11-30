import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { createResearchRevisionFixture } from "./fixtures/research-revision-test-fixture.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) throw new Error("Revision audit requires isolated3307");

test("Revision actions and audit persist atomically in real MySQL", { skip: !enabled, timeout: 120_000 }, async t => {
  const environment: Record<string, string> = {
    NODE_ENV: "production", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "",
    OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CLAUDE_API_KEY: "", CLAUDE_BASE_URL: "", DEEPSEEK_BASE_URL: "",
    WEB_SEARCH_ENDPOINT: "", WEB_SEARCH_API_KEY: "", REDIS_URL: "", CROSSREF_CONTACT_EMAIL: "",
    RESEARCH_REVISION_GENERATOR_MODEL_ID: "deepseek-v4-flash", RESEARCH_REVISION_REVIEWER_MODEL_ID: "deepseek-v4-flash-thinking"
  };
  environment["JWT_SECRET"] = randomUUID();
  environment["DEEPSEEK_API_KEY"] = `synthetic-${randomUUID()}`;
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `revision_audit_${randomUUID().replaceAll("-", "")}`;
  let root: mysql.Connection | undefined; let clone: mysql.Pool | undefined;
  t.after(async () => {
    const networkCalls = external.mock.callCount(); t.mock.restoreAll();
    try {
      await clone?.end();
      if (root) {
        await root.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, []);
      }
    } finally { await root?.end(); await client.pool.end(); }
    assert.equal(networkCalls, 0);
    t.diagnostic("CLEANUP clone absent; actual external requests 0; object writes 0");
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  await root.query(`create database \`${cloneName}\``);
  const tables = new Set(["users", "audit_logs", "research_projects", "project_members", "research_manuscripts",
    "manuscript_revisions", "manuscript_sections", "research_claims", "claim_evidence", "evidence_regions",
    "research_sources", "source_snapshots", "research_source_chunks", "research_ingestion_jobs", "research_corpus_sources",
    "research_corpora", "research_source_objects", "research_parser_versions", "research_corpus_source_heads",
    "manuscript_proposals", "manuscript_proposal_sections", "research_revision_jobs", "research_revision_patch_sets",
    "research_revision_patch_items", "research_revision_patch_evidence", "research_revision_findings", "research_revision_patch_decisions"]);
  const [foreignKeys] = await root.query<mysql.RowDataPacket[]>(
    `select k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME,
      k.REFERENCED_COLUMN_NAME, k.ORDINAL_POSITION, r.UPDATE_RULE, r.DELETE_RULE
     from information_schema.KEY_COLUMN_USAGE k
     inner join information_schema.REFERENTIAL_CONSTRAINTS r on r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      and r.CONSTRAINT_NAME = k.CONSTRAINT_NAME and r.TABLE_NAME = k.TABLE_NAME
     where k.CONSTRAINT_SCHEMA = ? and k.REFERENCED_TABLE_NAME is not null
     order by k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, ["subject_agent_test"]);
  for (const table of tables) for (const row of foreignKeys) if (row.TABLE_NAME === table) tables.add(row.REFERENCED_TABLE_NAME);
  const quote = (value: string) => { assert.match(value, /^[a-z0-9_]+$/); return `\`${value}\``; };
  for (const table of tables) await root.query(`create table ${quote(cloneName)}.${quote(table)} like subject_agent_test.${quote(table)}`);
  const groups = new Map<string, mysql.RowDataPacket[]>();
  for (const row of foreignKeys.filter(item => tables.has(item.TABLE_NAME))) {
    const key = `${row.TABLE_NAME}:${row.CONSTRAINT_NAME}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  // Preserve migration FKs; do not suppress constraints to build a passing fixture.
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
  t.diagnostic(`SCHEMA ${tables.size} private tables, ${groups.size} actual foreign keys`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 5 });
  let failAudit = false; let injected = 0;
  function inspect(options: any) {
    const sql = typeof options === "string" ? options : options.sql;
    assert.doesNotMatch(sql, /\bsubject_agent_test\b/i);
    if (failAudit && /^insert into `audit_logs`/i.test(sql)) {
      injected += 1; throw new Error("Synthetic audit insert failure");
    }
  }
  const query = clone.query.bind(clone);
  t.mock.method(client.pool, "query", async (options: any, values: any) => { inspect(options); return query(options, values); });
  const getConnection = clone.getConnection.bind(clone); const acquired = new WeakSet<mysql.PoolConnection>();
  t.mock.method(client.pool, "getConnection", async () => {
    const connection = await getConnection();
    if (!acquired.has(connection)) {
      acquired.add(connection); const original = connection.query.bind(connection);
      t.mock.method(connection, "query", async (options: any, values: any) => { inspect(options); return original(options, values); });
      t.mock.method(connection, "execute", () => { throw new Error("Untracked SQL forbidden"); });
    }
    return connection;
  });
  t.mock.method(client.pool, "execute", () => { throw new Error("Untracked SQL forbidden"); });
  const db = drizzle(clone, { schema, mode: "default" });
  const { appRouter } = await import("../src/api/root.ts");
  const store = await import("../src/lib/research-revision-store.ts");
  const contract = await import("../src/lib/research-revision-contract.ts");
  const model = await import("../src/lib/research-revision-model.ts");
  const drizzleTools = await import("drizzle-orm");
  const [user] = await db.insert(schema.users).values({ name: "Synthetic revision owner", email: "revision-audit@example.invalid", role: "user" });
  const ownerId = Number(user.insertId); const requestId = `revision-audit-${randomUUID()}`;
  const owner = appRouter.createCaller({ user: { id: ownerId, name: "Synthetic revision owner", role: "user" },
    authMethod: "local", requestId, clientAddressHash: "synthetic-address-hash" });
  const base = await createResearchRevisionFixture({ appRouter, db, schema, drizzle: drizzleTools, ownerId, label: "Audit", marker: randomUUID() });
  const availability = model.validateResearchRevisionModelAvailability();
  const createInput = () => ({ projectId: base.project.id, manuscriptId: base.manuscriptId, baseRevisionId: base.revisionId,
    targetSectionId: base.sectionId, evidenceIds: [base.evidenceId], objective: "Synthetic private objective",
    requestKey: randomUUID(), confirmExternalProcessing: true as const,
    confirmedGeneratorModelAlias: availability.generator.modelAlias, confirmedReviewerModelAlias: availability.reviewer.modelAlias });
  async function createJob() { return (await owner.researchRevisions.create(createInput())).job; }
  async function waiting() {
    const job = await createJob(); const stored = await store.findResearchRevisionJob(base.project.id, job.id); assert.ok(stored);
    const leaseOwner = randomUUID();
    await db.update(schema.researchRevisionJobs).set({ status: "running", phase: "generate", attempt: 1, leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 60_000), heartbeatAt: new Date(), startedAt: new Date(), nextAttemptAt: null,
      version: stored.version + 1 }).where(eq(schema.researchRevisionJobs.id, stored.id));
    const claimed = await store.findResearchRevisionJob(base.project.id, job.id); assert.ok(claimed);
    const loaded = await store.loadResearchRevisionJobInput(claimed); const start = loaded.baseSection.content.indexOf("十个");
    const patchSet = contract.materializeResearchRevisionPatchSet({ baseSection: loaded.baseSection,
      allowedEvidenceKeys: loaded.evidence.map(item => item.evidenceKey), output: { summary: "Synthetic private summary",
        patches: [{ sectionKey: loaded.baseSection.sectionKey, start, end: start + 2, before: "十个", replacement: "十二个",
          intent: "factual", rationale: "Synthetic private rationale", evidenceKeys: [loaded.evidence[0]!.evidenceKey] }] } });
    const review = contract.materializeResearchRevisionReview({ patchSet, allowedEvidenceKeys: loaded.evidence.map(item => item.evidenceKey),
      output: { overall: "approve", summary: "Synthetic review", findings: [], patchReviews: [{ patchKey: patchSet.patches[0]!.patchKey,
        recommendation: "accept", reason: "Synthetic private review reason", evidenceKeys: [loaded.evidence[0]!.evidenceKey] }] } });
    assert.equal(await store.beginResearchRevisionReview({ jobId: claimed.id, owner: leaseOwner }), true);
    assert.equal(await store.completeResearchRevisionReview({ jobId: claimed.id, owner: leaseOwner, patchSet, review,
      generatorUsage: { inputTokens: 5, outputTokens: 5, costMicros: 1 }, reviewerUsage: { inputTokens: 5, outputTokens: 5, costMicros: 1 } }), true);
    const result = await owner.researchRevisions.byId({ projectId: base.project.id, jobId: job.id });
    assert.ok(result.patchSet); return result;
  }
  type Waiting = Awaited<ReturnType<typeof waiting>>;
  const decision = (value: Waiting, choice: "accept" | "reject" = "accept") => ({ projectId: base.project.id, jobId: value.job.id,
    patchItemId: value.patchSet!.items[0]!.id, expectedJobVersion: value.job.version, expectedPatchSetVersion: value.patchSet!.version,
    expectedPatchItemVersion: value.patchSet!.items[0]!.version, decision: choice, requestKey: randomUUID(),
    ...(choice === "reject" ? { reason: "Synthetic private rejection reason" } : {}) });
  async function state() {
    const value: Record<string, unknown> = {};
    for (const table of ["research_revision_jobs", "research_revision_patch_sets", "research_revision_patch_items", "research_revision_patch_decisions",
      "research_revision_patch_evidence", "research_revision_findings", "manuscript_proposals", "manuscript_proposal_sections",
      "research_manuscripts", "manuscript_revisions", "manuscript_sections", "audit_logs"]) {
      const [rows] = await clone!.query(`select * from ${quote(table)} order by id`); value[table] = rows;
    }
    return value;
  }
  async function failAtAudit(operation: () => Promise<unknown>) {
    injected = 0; failAudit = true;
    try { await assert.rejects(operation(), { code: "INTERNAL_SERVER_ERROR" }); }
    finally { failAudit = false; }
    assert.equal(injected, 1, "Synthetic failure must hit the audit insert after business writes");
  }
  const audits = () => db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id);
  function auditMatches(row: typeof schema.auditLogs.$inferSelect, action: string, publicId: string) {
    assert.equal(row.actorId, ownerId); assert.equal(row.actorRole, "user"); assert.equal(row.requestId, requestId);
    assert.equal(row.ipHash, "synthetic-address-hash"); assert.equal(row.action, action); assert.equal(row.targetId, publicId);
    assert.equal(row.outcome, "success"); assert.equal(row.targetType, "research_revision_job");
    assert.doesNotMatch(JSON.stringify(row), /Synthetic private|十二个|十个/);
  }
  for (const status of ["queued", "waiting"] as const) {
    await t.test(`cancel ${status}: audit failure rolls back job and patch tree; retry succeeds`, async st => {
      const job = status === "queued" ? await createJob() : (await waiting()).job;
      const input = { projectId: base.project.id, jobId: job.id, expectedVersion: job.version };
      const before = await state(); await failAtAudit(() => owner.researchRevisions.cancel(input)); const after = await state();
      st.diagnostic(`OBSERVED cancel${status} failed request businessChanged=${JSON.stringify(before) !== JSON.stringify(after)}`);
      assert.deepEqual(after, before);
      const result = await owner.researchRevisions.cancel(input); assert.equal(result.job.status, "cancelled");
      const row = (await audits()).at(-1)!; auditMatches(row, "research_revision.cancel", job.id);
      assert.deepEqual(row.afterValue, { projectId: base.project.id, status: "cancelled" });
      const committed = await state(); await assert.rejects(owner.researchRevisions.cancel(input), { code: "CONFLICT" });
      assert.deepEqual(await state(), committed);
    });
  }
  for (const choice of ["accept", "reject"] as const) {
    await t.test(`${choice} patch: audit failure rolls back decision and versions; replay retains request audit`, async st => {
      const value = await waiting(); const input = decision(value, choice); const before = await state();
      await failAtAudit(() => owner.researchRevisions.decidePatch(input)); const after = await state();
      st.diagnostic(`OBSERVED ${choice} failed request businessChanged=${JSON.stringify(before) !== JSON.stringify(after)}`);
      assert.deepEqual(after, before);
      const result = await owner.researchRevisions.decidePatch(input); assert.equal(result.idempotent, false);
      auditMatches((await audits()).at(-1)!, "research_revision.patch_decide", value.job.id);
      const committed = await state();
      await failAtAudit(() => owner.researchRevisions.decidePatch(input)); assert.deepEqual(await state(), committed);
      assert.equal((await owner.researchRevisions.decidePatch(input)).idempotent, true);
      const latest = (await audits()).at(-1)!; auditMatches(latest, "research_revision.patch_decide", value.job.id);
      assert.deepEqual(latest.afterValue, { projectId: base.project.id, decision: choice, reasonProvided: choice === "reject", idempotent: true });
    });
  }
  await t.test("finalize audit failure rolls back proposal and sections; retry/replay never moves manuscript head", async st => {
    const value = await waiting(); const decided = await owner.researchRevisions.decidePatch(decision(value));
    const input = { projectId: base.project.id, jobId: value.job.id, expectedJobVersion: decided.job.version,
      expectedPatchSetVersion: decided.patchSet!.version, requestKey: randomUUID(), title: "Synthetic private proposal title" };
    const before = await state(); await failAtAudit(() => owner.researchRevisions.finalize(input)); const after = await state();
    st.diagnostic(`OBSERVED finalize failed request businessChanged=${JSON.stringify(before) !== JSON.stringify(after)}`);
    assert.deepEqual(after, before);
    const result = await owner.researchRevisions.finalize(input); assert.equal(result.idempotent, false); assert.equal(result.proposalOnly, true);
    auditMatches((await audits()).at(-1)!, "research_revision.finalize_proposal", value.job.id);
    const committed = await state();
    assert.deepEqual(committed.research_manuscripts, before.research_manuscripts);
    assert.deepEqual(committed.manuscript_revisions, before.manuscript_revisions);
    await failAtAudit(() => owner.researchRevisions.finalize(input)); assert.deepEqual(await state(), committed);
    const replay = await owner.researchRevisions.finalize(input); assert.equal(replay.idempotent, true); assert.equal(replay.outputProposalId, result.outputProposalId);
    const latest = (await audits()).at(-1)!; auditMatches(latest, "research_revision.finalize_proposal", value.job.id);
    assert.deepEqual(latest.afterValue, { projectId: base.project.id, outputProposalId: result.outputProposalId, currentRevisionMoved: false, idempotent: true });
    const replayed = await state(); await assert.rejects(owner.researchRevisions.finalize({ ...input, title: "Different title" }), { code: "CONFLICT" });
    assert.deepEqual(await state(), replayed);
  });
  for (const operation of ["create", "retry"] as const) {
    await t.test(`${operation} existing disclosure audit remains atomic`, async () => {
      const input = createInput();
      let invoke: () => Promise<unknown> = () => owner.researchRevisions.create(input);
      if (operation === "retry") {
        const job = await createJob(); const cancelled = await owner.researchRevisions.cancel({ projectId: base.project.id, jobId: job.id, expectedVersion: job.version });
        const retryInput = { projectId: base.project.id, jobId: job.id, expectedVersion: cancelled.job.version,
          requestKey: randomUUID(), confirmExternalProcessing: true as const,
          confirmedGeneratorModelAlias: availability.generator.modelAlias, confirmedReviewerModelAlias: availability.reviewer.modelAlias };
        invoke = () => owner.researchRevisions.retry(retryInput);
      }
      const before = await state(); await failAtAudit(invoke); assert.deepEqual(await state(), before); await invoke();
    });
  }
});
