import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Manuscript concurrency requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
type Change = "downgrade" | "remove" | "archive";
type Operation = "create" | "commit";
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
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
async function settled(operation: () => Promise<unknown>): Promise<Outcome<unknown>> {
  try { return { ok: true, value: await operation() }; }
  catch (error) {
    const domain = error as { code?: string; message?: string; cause?: unknown };
    if (["NOT_FOUND", "FORBIDDEN", "CONFLICT", "UNAUTHORIZED"].includes(domain.code ?? "")) {
      return { ok: false, code: domain.code!, message: domain.message ?? "" };
    }
    let cause: unknown = error;
    for (let depth = 0; depth < 6 && cause && typeof cause === "object"; depth += 1) {
      const item = cause as { code?: string; cause?: unknown };
      if (/^ER_[A-Z0-9_]+$/.test(item.code ?? "")) return { ok: false, code: item.code!, message: "database error" };
      cause = item.cause;
    }
    return { ok: false, code: domain.code ?? "INTERNAL_SERVER_ERROR", message: "internal error" };
  }
}

test("Manuscript real MySQL authorization and commit interleavings", { skip: !enabled, timeout: 180_000 }, async t => {
  const environment: Record<string, string> = {
    NODE_ENV: "production", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", SILICONFLOW_API_KEY: "",
    OPENAI_API_KEY: "", CLAUDE_API_KEY: "", DEEPSEEK_API_KEY: "", WEB_SEARCH_ENDPOINT: "", REDIS_URL: ""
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
  const cloneName = `manuscript_concurrency_${randomUUID().replaceAll("-", "")}`;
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
        assert.deepEqual(remaining, [], "private clone must be absent after cleanup");
        t.diagnostic("CLEANUP private clone absent; fixture residual rows 0; object writes 0; external calls 0");
      }
    } finally {
      await root?.end();
      await client.pool.end();
    }
    assert.equal(externalCalls, 0);
  });
  root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root",
    password: "test_root_password", timezone: "Z", connectTimeout: 5_000 });
  await root.query(`create database \`${cloneName}\``);
  await root.query(`use \`${cloneName}\``);
  for (const table of ["users", "audit_logs", "research_projects", "project_members"]) {
    const [ddl] = await root.query<mysql.RowDataPacket[]>(`show create table subject_agent_test.\`${table}\``);
    const statement = String(ddl[0]!["Create Table"]);
    assert.doesNotMatch(statement, /`subject_agent_test`\./);
    await root.query(statement);
  }
  // CREATE TABLE LIKE would omit the parent/head FKs, including those absent from schema.ts.
  const migrations = await readFile(new URL("../drizzle/0015_research_artifacts_claim_evidence.sql", import.meta.url), "utf8");
  const statements = migrations.split("--> statement-breakpoint").map(value => value.trim());
  for (const table of ["research_manuscripts", "manuscript_revisions", "manuscript_sections"]) {
    const statement = statements.find(value => value.startsWith(`CREATE TABLE \`${table}\``));
    assert.ok(statement, "required table must come from the actual migration");
    await root.query(statement);
  }
  const headFk = statements.find(value => value.startsWith("ALTER TABLE `research_manuscripts`"));
  assert.ok(headFk);
  await root.query(headFk);
  for (const file of ["0016_manuscript_proposals_agent_binding.sql", "0026_sweet_titania.sql"]) {
    const migration = await readFile(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
    for (const part of migration.split("--> statement-breakpoint")) {
      const start = part.indexOf("ALTER TABLE `manuscript_revisions`");
      if (start !== -1) await root.query(part.slice(start));
    }
  }
  const [foreignKeys] = await root.query<mysql.RowDataPacket[]>(
    "select CONSTRAINT_NAME as name, TABLE_NAME as child, REFERENCED_TABLE_NAME as parent from information_schema.REFERENTIAL_CONSTRAINTS where CONSTRAINT_SCHEMA = ?",
    [cloneName]);
  for (const name of ["research_manuscripts_project_fk", "manuscript_revisions_project_manuscript_fk",
    "manuscript_revisions_parent_fk", "research_manuscripts_current_revision_fk", "manuscript_sections_revision_fk"]) {
    assert.ok(foreignKeys.some(row => row.name === name), `migration FK must exist: ${name}`);
  }
  assert.equal(foreignKeys.some(row => row.child === "manuscript_revisions" && row.parent === "research_projects"), false);
  t.diagnostic("FK migration parent/head/project/section constraints present; revision has no direct project FK");
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const actors = new AsyncLocalStorage<"writer" | "contender">();
  type QueryEvent = { sql: string; actor?: "writer" | "contender"; threadId?: number };
  let afterQuery: ((event: QueryEvent) => Promise<void>) | undefined;
  let beforeQuery: ((event: QueryEvent) => void) | undefined;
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
        assert.doesNotMatch(sql, /\bsubject_agent_test\b/i, "application SQL must stay inside its clone");
        const actor = actors.getStore();
        if (actor) threadIds.set(actor, connection.threadId);
        const event = { sql, actor, threadId: connection.threadId };
        beforeQuery?.(event);
        const result = await query(options, values);
        await afterQuery?.(event);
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
    const event = { sql, actor: actors.getStore() };
    beforeQuery?.(event);
    const result = await directQuery(options, values);
    await afterQuery?.(event);
    return result;
  });
  t.mock.method(client.pool, "getConnection", clone.getConnection.bind(clone));
  t.mock.method(client.pool, "execute", () => { throw new Error("Untracked SQL execution forbidden"); });
  const db = drizzle(clone, { schema, mode: "default" });
  const { researchManuscriptsRouter } = await import("../src/api/research-manuscripts.ts");
  const sectionsLib = await import("../src/lib/manuscript-sections.ts");
  const ids: number[] = [];
  for (const name of ["Owner", "Editor", "Outsider"]) {
    const [inserted] = await db.insert(schema.users).values({ name: `Manuscript ${name}`,
      email: `manuscript-${name.toLowerCase()}@example.invalid`, role: "user" });
    ids.push(Number(inserted.insertId));
  }
  const [ownerId, editorId, outsiderId] = ids as [number, number, number];
  const caller = (id: number, role: "user" | "admin" = "user") => researchManuscriptsRouter.createCaller({
    user: { id, name: "Synthetic manuscript actor", role }, authMethod: "local", requestId: randomUUID()
  });
  const editor = caller(editorId);
  async function fixture(st: TestContext) {
    st.after(async () => {
      release?.(); afterQuery = undefined; beforeQuery = undefined;
      await clone!.query("update research_manuscripts set current_revision_id = null");
      await clone!.query("update manuscript_revisions set parent_revision_id = null");
      for (const table of ["audit_logs", "manuscript_sections", "manuscript_revisions", "research_manuscripts", "project_members", "research_projects"]) {
        await clone!.query(`delete from \`${table}\``);
        const [rows] = await clone!.query<mysql.RowDataPacket[]>(`select count(*) as n from \`${table}\``);
        assert.equal(Number(rows[0]!.n), 0, "fixture cleanup must preserve FKs and leave zero rows");
      }
    });
    const [project] = await db.insert(schema.researchProjects).values({ ownerId, title: "Synthetic project" });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values([{ projectId, userId: ownerId, role: "owner" }, { projectId, userId: editorId, role: "editor" }]);
    const original = await editor.create({ projectId, title: "Synthetic manuscript" });
    await db.delete(schema.auditLogs);
    return { projectId, ...original };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const commitInput = (f: Fixture, key = randomUUID(), text = "New synthetic manuscript content") => ({
    projectId: f.projectId, manuscriptId: f.id, manuscriptVersion: f.version, baseRevisionId: f.revisionId,
    idempotencyKey: key, sections: [{ sectionKey: "body_section", heading: "Body", level: 1, content: text }]
  });
  const write = (operation: Operation, f: Fixture) => operation === "create"
    ? editor.create({ projectId: f.projectId, title: "Created after permission preflight" }) : editor.commitRevision(commitInput(f));
  const snapshot = async () => ({
    manuscripts: await db.select().from(schema.researchManuscripts).orderBy(schema.researchManuscripts.id),
    revisions: await db.select().from(schema.manuscriptRevisions).orderBy(schema.manuscriptRevisions.id),
    sections: await db.select().from(schema.manuscriptSections).orderBy(schema.manuscriptSections.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  async function changeAccess(f: Fixture, change: Change) {
    await db.transaction(async tx => {
      await tx.select().from(schema.researchProjects).where(eq(schema.researchProjects.id, f.projectId)).for("update");
      await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId))).for("update");
      if (change === "archive") await tx.update(schema.researchProjects).set({ status: "archived", archivedAt: new Date(), version: 2 }).where(eq(schema.researchProjects.id, f.projectId));
      else if (change === "remove") await tx.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
      else await tx.update(schema.projectMembers).set({ role: "viewer" }).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
    });
  }
  const expectedDenial = (change: Change) => change === "remove"
    ? { ok: false, code: "NOT_FOUND", message: "科研项目不存在" }
    : change === "archive" ? { ok: false, code: "CONFLICT", message: "项目已归档，请先恢复后再修改" }
      : { ok: false, code: "FORBIDDEN", message: "当前项目角色无权执行此操作" };

  let lockWaits = 0;
  async function interleave(firstActor: "writer" | "contender", first: () => Promise<unknown>, second: () => Promise<unknown>) {
    threadIds.clear();
    const secondActor = firstActor === "writer" ? "contender" : "writer";
    const held = latch(); const resume = latch(); release = resume.resolve;
    afterQuery = async event => {
      if (event.actor !== firstActor || !/from `research_projects`/.test(event.sql) || !/for update/i.test(event.sql)) return;
      afterQuery = undefined; held.resolve(); await resume.promise;
    };
    const firstResult = actors.run(firstActor, () => settled(first));
    let secondResult: Promise<Outcome<unknown>> | undefined;
    let secondDone = false;
    try {
      await bounded(held.promise, "First project lock was not reached");
      secondResult = actors.run(secondActor, () => settled(second)).then(value => { secondDone = true; return value; });
      let observed = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [rows] = await root!.query<mysql.RowDataPacket[]>(
          `select w.REQUESTING_THREAD_ID from performance_schema.data_lock_waits w
           inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
           inner join performance_schema.threads r on r.THREAD_ID = w.REQUESTING_THREAD_ID
           where b.PROCESSLIST_ID = ? and r.PROCESSLIST_ID = ?`,
          [threadIds.get(firstActor) ?? -1, threadIds.get(secondActor) ?? -1]);
        if (rows.length) { observed = true; break; }
        assert.equal(secondDone, false, "Second operation must wait on a real MySQL lock");
        await delay(10);
      }
      assert.equal(observed, true, "Expected a real two-connection InnoDB lock wait");
      assert.notEqual(threadIds.get(firstActor), threadIds.get(secondActor));
      lockWaits += 1;
      resume.resolve();
      return [await bounded(firstResult, "First operation did not settle"),
        await bounded(secondResult, "Second operation did not settle")] as const;
    } finally {
      resume.resolve(); afterQuery = undefined;
      await firstResult;
      if (secondResult) await secondResult;
    }
  }

  for (const operation of ["create", "commit"] as const) {
    for (const change of ["downgrade", "remove", "archive"] as const) {
      await t.test(`${operation}: ${change} committed after preflight rejects without writes`, async st => {
        const f = await fixture(st);
        const reached = latch(); const resume = latch(); release = resume.resolve;
        afterQuery = async event => {
          if (event.actor !== "writer" || !/from `research_projects` inner join `project_members`/.test(event.sql) || /for update/i.test(event.sql)) return;
          afterQuery = undefined; reached.resolve(); await resume.promise;
        };
        const pending = actors.run("writer", () => settled(() => write(operation, f)));
        try {
          await bounded(reached.promise, "Permission preflight was not reached");
          await changeAccess(f, change);
          const before = await snapshot();
          resume.resolve();
          const outcome = await bounded(pending, "Write did not settle");
          const after = await snapshot();
          st.diagnostic(`OBSERVED code=${outcome.ok ? "SUCCESS" : outcome.code}; manuscript_delta=${after.manuscripts.length - before.manuscripts.length}; revision_delta=${after.revisions.length - before.revisions.length}; audit_delta=${after.audits.length - before.audits.length}`);
          assert.equal(outcome.ok ? "SUCCESS" : outcome.code, expectedDenial(change).code);
          assert.deepEqual(outcome, expectedDenial(change));
          assert.deepEqual(after, before, "Denied writer must not change manuscript, revision, section or audit rows");
        } finally { resume.resolve(); afterQuery = undefined; await pending; }
      });
    }
  }

  for (const operation of ["create", "commit"] as const) {
    for (const change of ["downgrade", "remove", "archive"] as const) {
      for (const first of ["writer", "contender"] as const) {
        await t.test(`${operation}: ${change}, ${first} holds project first`, async st => {
          const f = await fixture(st);
          const before = await snapshot();
          const writer = () => write(operation, f);
          const revoker = () => changeAccess(f, change);
          const results = first === "writer" ? await interleave(first, writer, revoker) : await interleave(first, revoker, writer);
          const writerResult = results[first === "writer" ? 0 : 1];
          const revokeResult = results[first === "writer" ? 1 : 0];
          assert.equal(revokeResult.ok, true);
          const after = await snapshot();
          if (first === "contender") {
            assert.deepEqual(writerResult, expectedDenial(change));
            assert.deepEqual(after, before, "Revocation that wins must prevent all manuscript/audit writes");
          } else {
            assert.equal(writerResult.ok, true, "Write authorized while holding project may finish before revocation");
            assert.equal(after.manuscripts.length, before.manuscripts.length + (operation === "create" ? 1 : 0));
            assert.equal(after.revisions.length, before.revisions.length + 1);
            assert.equal(after.audits.length, 1);
            assert.equal(after.audits[0]!.action, operation === "create" ? "research_manuscript.create" : "research_manuscript.commit_revision");
            assert.equal(after.audits[0]!.actorId, editorId);
            assert.equal(after.audits[0]!.outcome, "success");
          }
          assert.deepEqual(await settled(writer), expectedDenial(change));
          assert.deepEqual(await snapshot(), after, "Subsequent revoked requests must not write");
        });
      }
    }
  }

  for (const operation of ["create", "commit"] as const) {
    for (const state of ["missing-project", "missing-member", "viewer", "reviewer", "archived", "archived-viewer", "archived-missing", "outside-admin"] as const) {
      await t.test(`${operation}: ${state} preserves denial code and message`, async st => {
        const f = await fixture(st);
        let input = f;
        let actor = editor;
        let expected = expectedDenial("remove");
        if (state === "missing-project") input = { ...f, projectId: f.projectId + 1_000_000 };
        if (state === "missing-member" || state === "archived-missing") await changeAccess(f, "remove");
        if (["viewer", "reviewer", "archived-viewer"].includes(state)) {
          await db.update(schema.projectMembers).set({ role: state === "reviewer" ? "reviewer" : "viewer" })
            .where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
          expected = expectedDenial("downgrade");
        }
        if (state.startsWith("archived")) {
          await changeAccess(f, "archive");
          if (state === "archived") expected = expectedDenial("archive");
        }
        if (state === "outside-admin") actor = caller(outsiderId, "admin");
        const before = await snapshot();
        const result = await settled(() => operation === "create"
          ? actor.create({ projectId: input.projectId, title: "Denied create" }) : actor.commitRevision(commitInput(input)));
        assert.deepEqual(result, expected);
        assert.deepEqual(await snapshot(), before);
      });
    }
  }

  for (const operation of ["create", "commit"] as const) {
    await t.test(`${operation}: audit database failure rolls back every manuscript write`, async st => {
      const f = await fixture(st);
      const before = await snapshot();
      let auditAttempts = 0;
      beforeQuery = event => { if (/^insert into `audit_logs`/i.test(event.sql)) auditAttempts += 1; };
      await clone!.query("create trigger reject_manuscript_audit before insert on audit_logs for each row signal sqlstate '45000' set message_text = 'Synthetic audit failure'");
      try {
        const result = await settled(() => write(operation, f));
        assert.equal(result.ok ? "SUCCESS" : result.code, "ER_SIGNAL_EXCEPTION");
        assert.equal(auditAttempts, 1, "Database failure must be reached after the business writes");
        assert.deepEqual(await snapshot(), before, "Audit failure must roll back revisions, sections and current head");
      } finally {
        beforeQuery = undefined;
        await clone!.query("drop trigger if exists reject_manuscript_audit");
      }
    });
  }

  for (const sameKey of [false, true]) {
    await t.test(`same manuscript concurrent commits ${sameKey ? "replay one request" : "allow one competing revision"}`, async st => {
      const f = await fixture(st);
      const one = commitInput(f);
      const two = sameKey ? one : commitInput(f, randomUUID(), "Competing synthetic content");
      const [first, second] = await interleave("writer", () => editor.commitRevision(one), () => editor.commitRevision(two));
      assert.equal(first.ok, true);
      if (sameKey) {
        assert.equal(second.ok, true);
        if (first.ok && second.ok) {
          const a = first.value as Awaited<ReturnType<typeof editor.commitRevision>>;
          const b = second.value as Awaited<ReturnType<typeof editor.commitRevision>>;
          assert.equal(a.revisionId, b.revisionId);
          assert.equal(a.idempotent, false);
          assert.equal(b.idempotent, true);
        }
      } else {
        assert.equal(second.ok ? "SUCCESS" : second.code, "CONFLICT");
      }
      const after = await snapshot();
      assert.equal(after.manuscripts.length, 1);
      assert.equal(after.manuscripts[0]!.version, 2);
      assert.equal(after.revisions.length, 2);
      assert.deepEqual(after.revisions.map(row => row.revisionNo), [1, 2]);
      assert.equal(after.revisions[1]!.parentRevisionId, f.revisionId);
      assert.equal(after.manuscripts[0]!.currentRevisionId, after.revisions[1]!.id);
      assert.equal(after.audits.length, 1);
      assert.equal(after.audits[0]!.targetId, String(after.revisions[1]!.id));
      assert.equal(after.revisions[1]!.contentHash, sectionsLib.manuscriptContentHash(sectionsLib.normalizeManuscriptSections(one.sections)));
      assert.equal(after.sections.filter(row => row.revisionId === after.revisions[1]!.id).length, 1);
    });
  }

  await t.test("commit preserves no-change, immutable history, version CAS and child isolation", async st => {
    const f = await fixture(st);
    const before = await snapshot();
    const unchanged = { ...commitInput(f), sections: before.sections.map(({ sectionKey, heading, level, content }) => ({ sectionKey, heading, level, content })) };
    const result = await editor.commitRevision(unchanged);
    assert.equal(result.noChange, true);
    assert.equal(result.revisionId, f.revisionId);
    assert.deepEqual(await snapshot(), before);
    for (const input of [{ ...commitInput(f), manuscriptVersion: f.version + 1 },
      { ...commitInput(f), baseRevisionId: f.revisionId + 1_000_000 },
      { ...commitInput(f), manuscriptId: f.id + 1_000_000 }]) {
      const denied = await settled(() => editor.commitRevision(input));
      assert.equal(denied.ok ? "SUCCESS" : denied.code, input.manuscriptId !== f.id ? "NOT_FOUND" : "CONFLICT");
      assert.deepEqual(await snapshot(), before);
    }
  });
  await t.test("owner retains create and commit capability with one audit per write", async st => {
    const f = await fixture(st);
    const owner = caller(ownerId);
    const created = await owner.create({ projectId: f.projectId, title: "Owner manuscript" });
    const committed = await owner.commitRevision(commitInput({ ...created, projectId: f.projectId }));
    assert.equal(committed.version, 2);
    const after = await snapshot();
    assert.equal(after.manuscripts.length, 2);
    assert.equal(after.revisions.length, 3);
    assert.deepEqual(after.audits.map(row => [row.action, row.actorId]), [
      ["research_manuscript.create", ownerId], ["research_manuscript.commit_revision", ownerId]
    ]);
  });
  await t.test("migration parent and current-head foreign keys reject dangling references", async st => {
    const f = await fixture(st);
    const before = await snapshot();
    const parent = await settled(() => db.insert(schema.manuscriptRevisions).values({ projectId: f.projectId,
      manuscriptId: f.id, revisionNo: 2, parentRevisionId: f.revisionId + 1_000_000,
      contentHash: f.contentHash, idempotencyKey: randomUUID(), createdBy: editorId }));
    assert.equal(parent.ok ? "SUCCESS" : parent.code, "ER_NO_REFERENCED_ROW_2");
    const head = await settled(() => db.update(schema.researchManuscripts).set({ currentRevisionId: f.revisionId + 1_000_000 })
      .where(eq(schema.researchManuscripts.id, f.id)));
    assert.equal(head.ok ? "SUCCESS" : head.code, "ER_NO_REFERENCED_ROW_2");
    assert.deepEqual(await snapshot(), before);
  });
  t.diagnostic(`LOCK_WAITS ${lockWaits} verified real two-connection MySQL waits; external HTTP 0`);
  assert.equal(external.mock.callCount(), 0);
});
