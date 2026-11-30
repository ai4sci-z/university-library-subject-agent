import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Source access requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type ActorName = "anonymous" | "owner" | "editor" | "reviewer" | "viewer" | "outsiderUser" | "outsiderExpert" | "outsiderAdmin";
type Route = "list" | "byId" | "snapshot" | "importDoi";

// Direct procedure + real SQL evidence; HTTP sessions and concurrent ACL transitions belong to separate suites.
test("Sources real MySQL role matrix, object ownership and archive read contracts", { skip: !enabled, timeout: 120_000 }, async t => {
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
  let upstream: { endpoint: string; message: Record<string, unknown> } | undefined;
  let syntheticResponses = 0;
  let forbiddenFetches = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (upstream && url === upstream.endpoint) {
      syntheticResponses += 1;
      return Response.json({ message: upstream.message });
    }
    forbiddenFetches += 1;
    throw new Error("External fetch forbidden by source access test");
  });
  const client = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const cloneName = `sources_access_${randomUUID().replaceAll("-", "")}`;
  let root: mysql.Connection | undefined;
  let clone: mysql.Pool | undefined;
  t.after(async () => {
    const fetchCalls = fetchMock.mock.callCount();
    t.mock.restoreAll();
    try {
      await clone?.end();
      if (root) {
        await root.query(`drop database if exists \`${cloneName}\``);
        const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
        assert.deepEqual(remaining, []);
        t.diagnostic("CLEANUP private clone absent; fixture residual rows 0; external network calls 0");
      }
    } finally { await root?.end(); await client.pool.end(); }
    assert.equal(forbiddenFetches, 0, "Only exact synthetic Crossref fixtures may be requested");
    assert.equal(fetchCalls, syntheticResponses);
    t.diagnostic(`UPSTREAM exact synthetic responses ${syntheticResponses}; forbidden attempts ${forbiddenFetches}`);
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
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
  // LIKE omits foreign keys. Clone the transitive parent closure and restore every real constraint.
  for (const table of tables) for (const row of foreignKeys) if (row.TABLE_NAME === table) tables.add(row.REFERENCED_TABLE_NAME);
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
  assert.ok(groups.has("source_snapshots:source_snapshots_project_source_fk"));
  assert.ok(groups.has("source_snapshots:source_snapshots_project_object_fk"));
  const [restored] = await root.query<mysql.RowDataPacket[]>("select CONSTRAINT_NAME from information_schema.REFERENTIAL_CONSTRAINTS where CONSTRAINT_SCHEMA = ?", [cloneName]);
  assert.equal(restored.length, groups.size);
  t.diagnostic(`SCHEMA private tables ${tables.size}; actual foreign keys ${groups.size}`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: cloneName, timezone: "Z", connectionLimit: 3 });
  let writeStatements = 0;
  function inspectSql(options: string | { sql: string }) {
    const sql = typeof options === "string" ? options : options.sql;
    assert.doesNotMatch(sql, /\bsubject_agent_test\b/i);
    if (/^\s*(insert|update|delete|replace|truncate|alter|drop|create)\b/i.test(sql)) writeStatements += 1;
  }
  const directQuery = clone.query.bind(clone);
  t.mock.method(client.pool, "query", async (options: any, values: any) => { inspectSql(options); return directQuery(options, values); });
  const getConnection = clone.getConnection.bind(clone);
  const acquired = new WeakSet<mysql.PoolConnection>();
  t.mock.method(client.pool, "getConnection", async () => {
    const connection = await getConnection();
    if (!acquired.has(connection)) {
      acquired.add(connection);
      await connection.query("set session innodb_lock_wait_timeout = 5");
      const query = connection.query.bind(connection);
      t.mock.method(connection, "query", async (options: any, values: any) => { inspectSql(options); return query(options, values); });
      t.mock.method(connection, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
    }
    return connection;
  });
  t.mock.method(client.pool, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
  const db = drizzle(clone, { schema, mode: "default" });
  const { researchSourcesRouter } = await import("../src/api/research-sources.ts");
  const { router } = await import("../src/trpc.ts");
  const scopedRouter = router({ researchSources: researchSourcesRouter });
  const names: ActorName[] = ["anonymous", "owner", "editor", "reviewer", "viewer", "outsiderUser", "outsiderExpert", "outsiderAdmin"];
  const actors = new Map<string, { id: number; name: string; role: "user" | "expert" | "admin" }>();
  for (const name of [...names.filter(name => name !== "anonymous"), "sharedReader"]) {
    const role = name === "outsiderExpert" ? "expert" : name === "outsiderAdmin" ? "admin" : "user";
    const [inserted] = await db.insert(schema.users).values({ name: `Synthetic ${name}`, email: `${name}@sources-access.invalid`, role });
    actors.set(name, { id: Number(inserted.insertId), name: `Synthetic ${name}`, role });
  }
  const caller = (name: string) => scopedRouter.createCaller({ user: actors.get(name) ?? null, authMethod: name === "anonymous" ? null : "local", requestId: randomUUID() });
  const ownerId = actors.get("owner")!.id;
  const [aInsert] = await db.insert(schema.researchProjects).values({ ownerId, title: "Synthetic source project A" });
  const [bInsert] = await db.insert(schema.researchProjects).values({ ownerId: actors.get("outsiderUser")!.id, title: "Synthetic source project B" });
  const projectA = Number(aInsert.insertId); const projectB = Number(bInsert.insertId);
  for (const role of ["owner", "editor", "reviewer", "viewer"] as const) {
    await db.insert(schema.projectMembers).values({ projectId: projectA, userId: actors.get(role)!.id, role });
  }
  await db.insert(schema.projectMembers).values([
    { projectId: projectB, userId: actors.get("outsiderUser")!.id, role: "owner" },
    { projectId: projectA, userId: actors.get("sharedReader")!.id, role: "viewer" },
    { projectId: projectB, userId: actors.get("sharedReader")!.id, role: "viewer" }
  ]);
  async function seedSource(projectId: number, archived: boolean) {
    const marker = randomUUID(); const payload = { fixture: marker, project: projectId, synthetic: true };
    const [source] = await db.insert(schema.researchSources).values({ projectId, canonicalType: "doi", canonicalKey: `doi:10.5555/${marker}`,
      title: `Synthetic source ${marker}`, provider: "crossref", doi: `10.5555/${marker}`, metadata: { fixture: marker },
      archivedAt: archived ? new Date() : null, createdBy: projectId === projectA ? ownerId : actors.get("outsiderUser")!.id });
    const sourceId = Number(source.insertId);
    const snapshotIds: number[] = [];
    for (const version of [1, 2]) {
      const [snapshot] = await db.insert(schema.sourceSnapshots).values({ projectId, sourceId, contentHash: hash(`${marker}-${version}`),
        provider: "crossref", rawPayload: { ...payload, version }, retrievedAt: new Date(`2026-09-${10 + version}T00:00:00Z`), parserVersion: "synthetic.v1" });
      snapshotIds.push(Number(snapshot.insertId));
    }
    return { sourceId, snapshotIds, marker };
  }
  const activeA = await seedSource(projectA, false); const archivedA = await seedSource(projectA, true);
  const activeB = await seedSource(projectB, false); const archivedB = await seedSource(projectB, true);
  async function state() {
    const result: Record<string, unknown> = {};
    for (const table of [...tables].sort()) {
      const [rows] = await clone!.query(`select * from ${quote(table)} order by id`);
      result[table] = rows;
    }
    return result;
  }
  async function noEffects(operation: () => Promise<unknown>) {
    const before = await state(); const writes = writeStatements; const fetches = fetchMock.mock.callCount();
    try { await operation(); }
    finally {
      assert.deepEqual(await state(), before, "Read/denial must not alter private fixture rows or audit");
      assert.equal(writeStatements, writes, "Read/denial must not attempt SQL writes");
      assert.equal(fetchMock.mock.callCount(), fetches, "Read/denial must not request even synthetic upstream data");
    }
  }
  const invoke = (name: string, route: Route, projectId: number) => {
    const api = caller(name);
    if (route === "list") return api.researchSources.list({ projectId });
    if (route === "byId") return api.researchSources.byId({ projectId, sourceId: activeA.sourceId });
    if (route === "snapshot") return api.researchSources.snapshot({ projectId, snapshotId: activeA.snapshotIds[0]! });
    return api.researchSources.importDoi({ projectId, doi: "10.5555/denied-source" });
  };
  function prepareUpstream(doi: string, title = "Synthetic Crossref source") {
    upstream = { endpoint: `https://api.crossref.org/works/${encodeURIComponent(doi)}`, message: {
      DOI: doi, URL: `https://doi.org/${doi}`, title: [title], type: "journal-article",
      author: [{ given: "Synthetic", family: "Researcher", affiliation: [{ name: "Synthetic University" }] }],
      published: { "date-parts": [[2026]] }, "container-title": ["Synthetic Journal"],
      publisher: "Synthetic Publisher", subject: ["Synthetic testing"], "is-referenced-by-count": 2
    } };
  }

  for (const archived of [false, true]) {
    await db.update(schema.researchProjects).set({ status: archived ? "archived" : "active", archivedAt: archived ? new Date() : null }).where(eq(schema.researchProjects.id, projectA));
    for (const name of names) for (const route of ["list", "byId", "snapshot", "importDoi"] as const) {
      await t.test(`${archived ? "archived" : "active"} project: ${name} researchSources.${route}`, async () => {
        const member = ["owner", "editor", "reviewer", "viewer"].includes(name);
        const code = name === "anonymous" ? "UNAUTHORIZED" : !member ? "NOT_FOUND" : route === "importDoi"
          ? name === "reviewer" || name === "viewer" ? "FORBIDDEN" : archived ? "CONFLICT" : null : null;
        if (code) {
          await noEffects(() => assert.rejects(invoke(name, route, projectA), { code }));
        } else if (route === "importDoi") {
          const doi = `10.5555/allowed-${name}`; prepareUpstream(doi);
          const before = await state(); const fetches = syntheticResponses;
          const result = await caller(name).researchSources.importDoi({ projectId: projectA, doi });
          upstream = undefined;
          assert.equal(syntheticResponses, fetches + 1);
          assert.equal(result.snapshotCreated, true);
          const [source] = await db.select().from(schema.researchSources).where(eq(schema.researchSources.id, result.sourceId));
          const [snapshot] = await db.select().from(schema.sourceSnapshots).where(eq(schema.sourceSnapshots.id, result.snapshotId));
          assert.equal(source?.projectId, projectA); assert.equal(source?.createdBy, actors.get(name)!.id);
          assert.equal(source?.canonicalKey, `doi:${doi}`); assert.equal(source?.publicationYear, 2026);
          assert.equal(snapshot?.projectId, projectA); assert.equal(snapshot?.sourceId, source?.id);
          assert.equal(snapshot?.contentHash, result.contentHash); assert.equal(snapshot?.snapshotType, "metadata");
          const after = await state();
          for (const table of tables) {
            const prior = before[table] as mysql.RowDataPacket[]; const current = after[table] as mysql.RowDataPacket[];
            if (["research_sources", "source_snapshots", "audit_logs"].includes(table)) {
              assert.equal(current.length, prior.length + 1); assert.deepEqual(current.slice(0, -1), prior);
            } else assert.deepEqual(current, prior);
          }
          const audit = (after.audit_logs as mysql.RowDataPacket[]).at(-1)!;
          assert.equal(audit.action, "research_source.import_doi"); assert.equal(audit.actor_id, actors.get(name)!.id);
          assert.equal(audit.target_id, String(result.sourceId));
          const auditValue = typeof audit.after_value === "string" ? JSON.parse(audit.after_value) : audit.after_value;
          assert.equal(auditValue.projectId, projectA); assert.equal(auditValue.snapshotId, result.snapshotId);
        } else await noEffects(async () => {
          const api = caller(name);
          if (route === "list") {
            const result = await api.researchSources.list({ projectId: projectA });
            const expected = await db.select({ id: schema.researchSources.id, archivedAt: schema.researchSources.archivedAt }).from(schema.researchSources).where(eq(schema.researchSources.projectId, projectA));
            assert.deepEqual(result.items.map(item => item.id).sort((a, b) => a - b), expected.filter(item => !item.archivedAt).map(item => item.id).sort((a, b) => a - b));
            assert.ok(result.items.every(item => !("metadata" in item) && !("rawPayload" in item)));
          } else if (route === "byId") {
            const result = await api.researchSources.byId({ projectId: projectA, sourceId: activeA.sourceId });
            assert.equal(result?.id, activeA.sourceId); assert.equal(result?.projectId, projectA);
            assert.deepEqual(result?.snapshots.map(item => item.id), [...activeA.snapshotIds].reverse());
            assert.ok(result?.snapshots.every(item => !("rawPayload" in item)));
          } else {
            const result = await api.researchSources.snapshot({ projectId: projectA, snapshotId: activeA.snapshotIds[0]! });
            assert.equal(result?.id, activeA.snapshotIds[0]); assert.equal(result?.projectId, projectA);
            assert.deepEqual(result?.rawPayload, { fixture: activeA.marker, project: projectA, synthetic: true, version: 1 });
          }
        });
      });
    }
  }
  await db.update(schema.researchProjects).set({ status: "active", archivedAt: null }).where(eq(schema.researchProjects.id, projectA));

  for (const name of ["owner", "editor", "reviewer", "viewer", "sharedReader"]) {
    await t.test(`${name}: A project with B sourceId/snapshotId returns no object`, () => noEffects(async () => {
      assert.equal(await caller(name).researchSources.byId({ projectId: projectA, sourceId: activeB.sourceId }), null);
      assert.equal(await caller(name).researchSources.snapshot({ projectId: projectA, snapshotId: activeB.snapshotIds[0]! }), null);
      assert.equal(await caller(name).researchSources.byId({ projectId: projectA, sourceId: archivedB.sourceId }), null);
      assert.equal(await caller(name).researchSources.snapshot({ projectId: projectA, snapshotId: archivedB.snapshotIds[0]! }), null);
    }));
  }
  await t.test("Shared membership does not authorize B project with A object IDs", () => noEffects(async () => {
    const api = caller("sharedReader");
    assert.equal((await api.researchSources.byId({ projectId: projectB, sourceId: activeB.sourceId }))?.id, activeB.sourceId);
    assert.equal((await api.researchSources.snapshot({ projectId: projectB, snapshotId: activeB.snapshotIds[0]! }))?.id, activeB.snapshotIds[0]);
    assert.equal(await api.researchSources.byId({ projectId: projectB, sourceId: activeA.sourceId }), null);
    assert.equal(await api.researchSources.snapshot({ projectId: projectB, snapshotId: activeA.snapshotIds[0]! }), null);
    assert.deepEqual((await api.researchSources.list({ projectId: projectB })).items.map(item => item.id), [activeB.sourceId]);
  }));
  for (const name of ["owner", "editor", "reviewer", "viewer"]) for (const route of ["list", "byId", "snapshot", "importDoi"] as const) {
    await t.test(`${name}: changing projectId to B cannot grant ${route}`, () => noEffects(() => assert.rejects(invoke(name, route, projectB), { code: "NOT_FOUND" })));
  }
  for (const name of ["owner", "editor", "reviewer", "viewer", "sharedReader"]) {
    await t.test(`${name}: source archive hides list/detail but preserves historical snapshot`, () => noEffects(async () => {
      assert.ok(!(await caller(name).researchSources.list({ projectId: projectA })).items.some(item => item.id === archivedA.sourceId));
      assert.equal(await caller(name).researchSources.byId({ projectId: projectA, sourceId: archivedA.sourceId }), null);
      const result = await caller(name).researchSources.snapshot({ projectId: projectA, snapshotId: archivedA.snapshotIds[1]! });
      assert.equal(result?.sourceId, archivedA.sourceId);
      assert.deepEqual(result?.rawPayload, { fixture: archivedA.marker, project: projectA, synthetic: true, version: 2 });
    }));
  }
  for (const route of ["list", "byId", "snapshot", "importDoi"] as const) {
    await t.test(`${route}: missing project is concealed without effects`, () => noEffects(() => assert.rejects(invoke("owner", route, 2_000_000_000), { code: "NOT_FOUND" })));
    await t.test(`${route}: malformed project input fails before effects`, () => noEffects(() => assert.rejects(invoke("owner", route, -1), { code: "BAD_REQUEST" })));
  }
  await t.test("Missing and malformed object identifiers do not expose any project data", () => noEffects(async () => {
    const api = caller("owner");
    assert.equal(await api.researchSources.byId({ projectId: projectA, sourceId: 2_000_000_000 }), null);
    assert.equal(await api.researchSources.snapshot({ projectId: projectA, snapshotId: 2_000_000_000 }), null);
    await assert.rejects(api.researchSources.byId({ projectId: projectA, sourceId: 0 }), { code: "BAD_REQUEST" });
    await assert.rejects(api.researchSources.snapshot({ projectId: projectA, snapshotId: 0 }), { code: "BAD_REQUEST" });
  }));
  await t.test("Real composite FK rejects a snapshot with a different source project", async () => {
    const before = await state();
    await assert.rejects(db.insert(schema.sourceSnapshots).values({ projectId: projectA, sourceId: activeB.sourceId,
      contentHash: hash("forbidden-source-project"), provider: "crossref", rawPayload: { synthetic: true }, retrievedAt: new Date(), parserVersion: "synthetic.v1" }),
    (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "ER_NO_REFERENCED_ROW_2");
    assert.deepEqual(await state(), before);
  });
});
