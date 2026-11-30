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
  throw new Error("Draft concurrency requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}
type Change = "downgrade" | "remove" | "archive";
type Operation = "save-create" | "save-update" | "save-replay" | "discard-existing" | "discard-absent";
type Actor = "writer" | "contender";
type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };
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
    const domain = error as { code?: string; message?: string; cause?: unknown };
    if (["NOT_FOUND", "FORBIDDEN", "CONFLICT", "UNAUTHORIZED", "BAD_REQUEST"].includes(domain.code ?? "")) {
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

test("Draft real MySQL authorization and private autosave interleavings", { skip: !enabled, timeout: 180_000 }, async t => {
  const environment: Record<string, string> = {
    NODE_ENV: "production", LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "",
    OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CLAUDE_API_KEY: "", CLAUDE_BASE_URL: "", DEEPSEEK_API_KEY: "", DEEPSEEK_BASE_URL: "",
    WEB_SEARCH_ENDPOINT: "", WEB_SEARCH_API_KEY: "", REDIS_URL: ""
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
  const cloneName = `draft_concurrency_${randomUUID().replaceAll("-", "")}`;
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
  // Actual migrations preserve circular head/parent FKs; CREATE TABLE LIKE would discard them.
  const migration = await readFile(new URL("../drizzle/0015_research_artifacts_claim_evidence.sql", import.meta.url), "utf8");
  const statements = migration.split("--> statement-breakpoint").map(value => value.trim());
  for (const table of ["research_manuscripts", "manuscript_revisions", "manuscript_sections"]) {
    const statement = statements.find(value => value.startsWith(`CREATE TABLE \`${table}\``));
    assert.ok(statement); await root.query(statement);
  }
  const headFk = statements.find(value => value.startsWith("ALTER TABLE `research_manuscripts`"));
  assert.ok(headFk); await root.query(headFk);
  for (const file of ["0016_manuscript_proposals_agent_binding.sql", "0026_sweet_titania.sql"]) {
    const sql = await readFile(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
    for (const part of sql.split("--> statement-breakpoint")) {
      const start = part.indexOf("ALTER TABLE `manuscript_revisions`");
      if (start !== -1) await root.query(part.slice(start));
    }
  }
  const draftMigration = await readFile(new URL("../drizzle/0017_manuscript_autosave_drafts.sql", import.meta.url), "utf8");
  for (const part of draftMigration.split("--> statement-breakpoint")) if (part.trim()) await root.query(part.trim());
  const [foreignKeys] = await root.query<mysql.RowDataPacket[]>(
    "select CONSTRAINT_NAME as name from information_schema.REFERENTIAL_CONSTRAINTS where CONSTRAINT_SCHEMA = ?", [cloneName]);
  for (const name of ["manuscript_draft_sections_draft_fk", "manuscript_drafts_base_revision_fk",
    "research_manuscripts_current_revision_fk", "manuscript_revisions_parent_fk", "research_manuscripts_project_fk"]) {
    assert.ok(foreignKeys.some(row => row.name === name), `migration FK must exist: ${name}`);
  }
  t.diagnostic(`FK ${foreignKeys.length} real migration constraints; draft/base/head/parent lineage present`);
  clone = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const actors = new AsyncLocalStorage<Actor>();
  type QueryEvent = { sql: string; actor?: Actor; threadId?: number };
  let afterQuery: ((event: QueryEvent) => Promise<void>) | undefined;
  let beforeQuery: ((event: QueryEvent) => void) | undefined;
  const threadIds = new Map<Actor, number>();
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
        assert.doesNotMatch(sql, /\bsubject_agent_test\b/i, "application SQL must remain in its clone");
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
  const { researchDraftsRouter } = await import("../src/api/research-drafts.ts");
  const { researchManuscriptsRouter } = await import("../src/api/research-manuscripts.ts");
  const ids: number[] = [];
  for (const name of ["owner", "editor", "outsider"]) {
    const [inserted] = await db.insert(schema.users).values({ name: `Draft ${name}`,
      email: `draft-${name}@example.invalid`, role: "user" });
    ids.push(Number(inserted.insertId));
  }
  const [ownerId, editorId, outsiderId] = ids as [number, number, number];
  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: "Synthetic draft actor", role }, authMethod: "local" as const, requestId: randomUUID()
  });
  const caller = (id: number, role: "user" | "admin" = "user") => researchDraftsRouter.createCaller(context(id, role));
  const editor = caller(editorId);
  const owner = caller(ownerId);
  const manuscripts = researchManuscriptsRouter.createCaller(context(editorId));
  async function fixture(st: TestContext) {
    st.after(async () => {
      release?.(); afterQuery = undefined; beforeQuery = undefined;
      await clone!.query("update research_manuscripts set current_revision_id = null");
      await clone!.query("update manuscript_revisions set parent_revision_id = null");
      for (const table of ["audit_logs", "manuscript_draft_sections", "manuscript_drafts", "manuscript_sections",
        "manuscript_revisions", "research_manuscripts", "project_members", "research_projects"]) {
        await clone!.query(`delete from \`${table}\``);
        const [rows] = await clone!.query<mysql.RowDataPacket[]>(`select count(*) as n from \`${table}\``);
        assert.equal(Number(rows[0]!.n), 0, "cleanup leaves zero rows with FKs still enabled");
      }
    });
    const [project] = await db.insert(schema.researchProjects).values({ ownerId, title: "Synthetic draft project" });
    const projectId = Number(project.insertId);
    await db.insert(schema.projectMembers).values([{ projectId, userId: ownerId, role: "owner" }, { projectId, userId: editorId, role: "editor" }]);
    const original = await manuscripts.create({ projectId, title: "Synthetic manuscript" });
    await db.delete(schema.auditLogs);
    return { projectId, manuscriptId: original.id, baseRevisionId: original.revisionId, manuscriptVersion: original.version };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const saveInput = (f: Fixture, expectedVersion = 0, content = "Private draft body", requestKey = randomUUID()) => ({
    projectId: f.projectId, manuscriptId: f.manuscriptId, baseRevisionId: f.baseRevisionId,
    expectedVersion, requestKey, sections: [{ sectionKey: "draft_body", heading: "Draft body", level: 1, content }]
  });
  const discardInput = (f: Fixture, expectedVersion = 1) => ({ projectId: f.projectId, manuscriptId: f.manuscriptId, expectedVersion });
  const snapshot = async () => ({
    drafts: await db.select().from(schema.manuscriptDrafts).orderBy(schema.manuscriptDrafts.id),
    draftSections: await db.select().from(schema.manuscriptDraftSections).orderBy(schema.manuscriptDraftSections.id),
    manuscripts: await db.select().from(schema.researchManuscripts).orderBy(schema.researchManuscripts.id),
    revisions: await db.select().from(schema.manuscriptRevisions).orderBy(schema.manuscriptRevisions.id),
    sections: await db.select().from(schema.manuscriptSections).orderBy(schema.manuscriptSections.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  async function prepare(f: Fixture, operation: Operation) {
    const original = saveInput(f);
    if (!["save-create", "discard-absent"].includes(operation)) await editor.save(original);
    await db.delete(schema.auditLogs);
    return () => operation.startsWith("discard") ? editor.discard(discardInput(f))
      : editor.save(operation === "save-update" ? saveInput(f, 1, "Updated private draft") : original);
  }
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
  async function interleave(firstActor: Actor, first: () => Promise<unknown>, second: () => Promise<unknown>,
    lockMatches: (sql: string) => boolean = () => true) {
    threadIds.clear();
    const secondActor = firstActor === "writer" ? "contender" : "writer";
    const held = latch(); const resume = latch(); release = resume.resolve;
    // Suspend only after real SQL acquired a row lock; observe MySQL's actual waiting thread.
    afterQuery = async event => {
      if (event.actor !== firstActor || !/\bfor update\b/i.test(event.sql) || !lockMatches(event.sql)) return;
      afterQuery = undefined; held.resolve(); await resume.promise;
    };
    const firstResult = actors.run(firstActor, () => settled(first));
    let secondResult: Promise<Outcome> | undefined;
    let secondDone = false;
    try {
      await bounded(held.promise, "First transaction did not acquire its lock");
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
        assert.equal(secondDone, false, "Competing request must wait on a real MySQL row lock");
        await delay(10);
      }
      assert.equal(observed, true, "Expected a real two-connection InnoDB lock wait");
      assert.notEqual(threadIds.get(firstActor), threadIds.get(secondActor));
      lockWaits += 1;
      resume.resolve();
      return [await bounded(firstResult, "First request did not settle"), await bounded(secondResult, "Second request did not settle")] as const;
    } finally {
      resume.resolve(); afterQuery = undefined;
      await firstResult;
      if (secondResult) await secondResult;
    }
  }

  for (const operation of ["save-create", "save-update", "save-replay", "discard-existing", "discard-absent"] as const) {
    for (const change of ["downgrade", "remove", "archive"] as const) {
      await t.test(`${operation}: ${change} after preflight denies without side effects`, async st => {
        const f = await fixture(st);
        const write = await prepare(f, operation);
        const reached = latch(); const resume = latch(); release = resume.resolve;
        afterQuery = async event => {
          if (event.actor !== "writer" || !/from `research_projects` inner join `project_members`/.test(event.sql) || /for update/i.test(event.sql)) return;
          afterQuery = undefined; reached.resolve(); await resume.promise;
        };
        const pending = actors.run("writer", () => settled(write));
        try {
          await bounded(reached.promise, "Permission preflight not reached");
          await changeAccess(f, change);
          const before = await snapshot();
          resume.resolve();
          const outcome = await bounded(pending, "Draft operation did not settle");
          const after = await snapshot();
          st.diagnostic(`OBSERVED code=${outcome.ok ? "SUCCESS" : outcome.code}; draft_delta=${after.drafts.length - before.drafts.length}; draft_version=${after.drafts[0]?.version ?? 0}; section_changed=${JSON.stringify(after.draftSections) !== JSON.stringify(before.draftSections)}; audit_delta=${after.audits.length - before.audits.length}`);
          assert.deepEqual(outcome, expectedDenial(change));
          assert.deepEqual(after, before, "Revoked request may not change private drafts, immutable revisions or audits");
        } finally { resume.resolve(); afterQuery = undefined; await pending; }
      });
    }
  }

  for (const [operation, change] of [["save-create", "remove"], ["save-update", "downgrade"], ["discard-existing", "archive"]] as const) {
    for (const first of ["writer", "contender"] as const) {
      await t.test(`${operation}: ${change}, ${first} wins real transaction race`, async st => {
        const f = await fixture(st);
        const write = await prepare(f, operation);
        const before = await snapshot();
        const revoke = () => changeAccess(f, change);
        const results = first === "writer" ? await interleave(first, write, revoke) : await interleave(first, revoke, write);
        const written = results[first === "writer" ? 0 : 1];
        assert.equal(results[first === "writer" ? 1 : 0].ok, true);
        const after = await snapshot();
        if (first === "contender") {
          assert.deepEqual(written, expectedDenial(change));
          assert.deepEqual(after, before);
        } else {
          assert.equal(written.ok, true);
          assert.equal(after.drafts.length, operation === "discard-existing" ? 0 : 1);
          assert.equal(after.draftSections.length, operation === "discard-existing" ? 0 : 1);
          if (operation !== "discard-existing") assert.equal(after.drafts[0]!.version, operation === "save-update" ? 2 : 1);
          assert.deepEqual(after.audits.map(row => [row.action, row.actorId]), operation === "save-update" ? []
            : [[operation === "save-create" ? "manuscript_draft.create" : "manuscript_draft.discard", editorId]]);
          assert.deepEqual(after.manuscripts, before.manuscripts);
          assert.deepEqual(after.revisions, before.revisions);
          assert.deepEqual(after.sections, before.sections);
        }
        assert.deepEqual(await settled(write), expectedDenial(change));
        assert.deepEqual(await snapshot(), after);
      });
    }
  }

  for (const initialVersion of [0, 1]) {
    for (const sameKey of [false, true]) {
      await t.test(`concurrent save at v${initialVersion}: ${sameKey ? "same key replays once" : "competing key conflicts"}`, async st => {
        const f = await fixture(st);
        if (initialVersion) await editor.save(saveInput(f));
        await db.delete(schema.auditLogs);
        const before = await snapshot();
        const one = saveInput(f, initialVersion, "Winner content");
        const two = sameKey ? one : saveInput(f, initialVersion, "Losing content");
        const [first, second] = await interleave("writer", () => editor.save(one), () => editor.save(two));
        assert.equal(first.ok, true);
        if (sameKey) {
          assert.equal(second.ok, true);
          if (first.ok && second.ok) {
            const a = first.value as Awaited<ReturnType<typeof editor.save>>;
            const b = second.value as typeof a;
            assert.equal(a.draftId, b.draftId); assert.equal(a.version, b.version);
            assert.equal(a.idempotent, false); assert.equal(b.idempotent, true);
          }
        } else assert.equal(second.ok ? "SUCCESS" : second.code, "CONFLICT");
        const after = await snapshot();
        assert.equal(after.drafts.length, 1);
        assert.equal(after.drafts[0]!.version, initialVersion + 1);
        assert.equal(after.draftSections.length, 1);
        assert.equal(after.draftSections[0]!.content, one.sections[0]!.content);
        assert.equal(after.audits.length, initialVersion ? 0 : 1);
        assert.deepEqual(after.manuscripts, before.manuscripts);
        assert.deepEqual(after.revisions, before.revisions);
        assert.deepEqual(after.sections, before.sections);
        const replayMismatch = await settled(() => editor.save({ ...one, sections: two.sections.map(section => ({ ...section, content: "Reused key different content" })) }));
        assert.deepEqual(replayMismatch, { ok: false, code: "CONFLICT", message: "同一自动保存请求不能用于不同草稿内容" });
        assert.deepEqual(await snapshot(), after);
      });
    }
  }

  for (const saveFirst of [true, false]) {
    await t.test(`save versus discard: ${saveFirst ? "save" : "discard"} wins; stale competitor cannot destroy or resurrect data`, async st => {
      const f = await fixture(st);
      await editor.save(saveInput(f)); await db.delete(schema.auditLogs);
      const save = () => editor.save(saveInput(f, 1, "Safely updated content"));
      const discard = () => editor.discard(discardInput(f));
      const [first, second] = await interleave("writer", saveFirst ? save : discard, saveFirst ? discard : save,
        sql => /from `?manuscript_drafts`?\s/i.test(sql));
      assert.equal(first.ok, true);
      assert.equal(second.ok ? "SUCCESS" : second.code, "CONFLICT");
      const after = await snapshot();
      assert.equal(after.drafts.length, saveFirst ? 1 : 0);
      assert.equal(after.draftSections.length, saveFirst ? 1 : 0);
      if (saveFirst) {
        assert.equal(after.drafts[0]!.version, 2);
        assert.equal(after.draftSections[0]!.content, "Safely updated content");
      }
      assert.deepEqual(after.audits.map(row => row.action), saveFirst ? [] : ["manuscript_draft.discard"]);
    });
  }

  for (const operation of ["save-create", "discard-existing"] as const) {
    await t.test(`${operation}: real audit insertion failure rolls back draft and sections`, async st => {
      const f = await fixture(st);
      const write = await prepare(f, operation);
      const before = await snapshot();
      let attempts = 0;
      beforeQuery = event => { if (/^insert into `audit_logs`/i.test(event.sql)) attempts += 1; };
      await clone!.query("create trigger reject_draft_audit before insert on audit_logs for each row signal sqlstate '45000' set message_text = 'Synthetic audit failure'");
      try {
        const result = await settled(write);
        assert.equal(result.ok ? "SUCCESS" : result.code, "ER_SIGNAL_EXCEPTION");
        assert.equal(attempts, 1);
        assert.deepEqual(await snapshot(), before);
      } finally { beforeQuery = undefined; await clone!.query("drop trigger if exists reject_draft_audit"); }
    });
  }

  for (const state of ["archived-viewer", "archived-missing", "archived-editor", "reviewer", "outside-admin", "missing-project"] as const) {
    await t.test(`permission priority: ${state} denies save and absent-draft discard identically`, async st => {
      const f = await fixture(st);
      let actor = editor;
      let expected = expectedDenial("remove");
      if (state.startsWith("archived")) await changeAccess(f, "archive");
      if (state === "archived-missing") await changeAccess(f, "remove");
      if (state === "archived-editor") expected = expectedDenial("archive");
      if (state === "archived-viewer" || state === "reviewer") {
        await db.update(schema.projectMembers).set({ role: state === "reviewer" ? "reviewer" : "viewer" })
          .where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, editorId)));
        expected = expectedDenial("downgrade");
      }
      if (state === "outside-admin") actor = caller(outsiderId, "admin");
      const target = state === "missing-project" ? { ...f, projectId: f.projectId + 1_000_000 } : f;
      const before = await snapshot();
      assert.deepEqual(await settled(() => actor.save(saveInput(target))), expected);
      assert.deepEqual(await settled(() => actor.discard(discardInput(target))), expected);
      assert.deepEqual(await snapshot(), before);
    });
  }

  await t.test("private ownership: owner/editor drafts remain separate and admin never bypasses membership", async st => {
    const f = await fixture(st);
    await editor.save(saveInput(f, 0, "Editor's private text"));
    assert.equal((await owner.get(discardInput(f))).draft, null);
    const before = await snapshot();
    assert.deepEqual(await owner.discard(discardInput(f)), { discarded: false, idempotent: true });
    assert.deepEqual(await snapshot(), before);
    const ownerSaved = await owner.save(saveInput(f, 0, "Owner's private text"));
    const editorView = await editor.get(discardInput(f));
    const ownerView = await owner.get(discardInput(f));
    assert.notEqual(ownerSaved.draftId, editorView.draft!.id);
    assert.equal(editorView.sections[0]!.content, "Editor's private text");
    assert.equal(ownerView.sections[0]!.content, "Owner's private text");
    assert.equal("lastRequestHash" in editorView.draft!, false);
    assert.equal("userId" in editorView.draft!, false);
    await owner.discard(discardInput(f));
    assert.deepEqual(await editor.get(discardInput(f)), editorView);
    const settledState = await snapshot();
    const outsider = caller(outsiderId, "admin");
    for (const action of [() => outsider.get(discardInput(f)), () => outsider.save(saveInput(f)), () => outsider.discard(discardInput(f))]) {
      assert.deepEqual(await settled(action), expectedDenial("remove"));
    }
    assert.deepEqual(await snapshot(), settledState);
    assert.doesNotMatch(JSON.stringify(settledState.audits), /Editor's private text|Owner's private text/);
  });

  await t.test("stale contract: confirmed head may advance while old draft remains private and saveable", async st => {
    const f = await fixture(st);
    await editor.save(saveInput(f));
    const committed = await manuscripts.commitRevision({ projectId: f.projectId, manuscriptId: f.manuscriptId,
      manuscriptVersion: f.manuscriptVersion, baseRevisionId: f.baseRevisionId, idempotencyKey: randomUUID(),
      sections: [{ sectionKey: "confirmed", heading: "Confirmed", level: 1, content: "Immutable confirmed v2" }] });
    const staleView = await editor.get(discardInput(f));
    assert.equal(staleView.stale, true); assert.equal(staleView.draft!.baseRevisionId, f.baseRevisionId);
    const saved = await editor.save(saveInput(f, 1, "Continue old baseline"));
    assert.equal(saved.stale, true); assert.equal(saved.version, 2);
    const before = await snapshot();
    assert.deepEqual(await settled(() => editor.save(saveInput({ ...f, baseRevisionId: committed.revisionId }, 2))),
      { ok: false, code: "CONFLICT", message: "草稿基线已经变化，系统不会自动合并或覆盖，请先处理版本差异" });
    assert.deepEqual(await settled(() => owner.save(saveInput(f))),
      { ok: false, code: "CONFLICT", message: "不能从过期版本新建自动草稿，请先刷新文稿" });
    assert.deepEqual(await settled(() => editor.discard(discardInput(f, 1))),
      { ok: false, code: "CONFLICT", message: "草稿已在其他页面更新，未执行放弃操作" });
    assert.deepEqual(await snapshot(), before);
    await editor.discard(discardInput(f, 2));
    assert.deepEqual(await editor.discard(discardInput(f, 2)), { discarded: false, idempotent: true });
    const recreated = await editor.save(saveInput({ ...f, baseRevisionId: committed.revisionId }));
    assert.equal(recreated.version, 1); assert.equal(recreated.stale, false);
    const after = await snapshot();
    assert.deepEqual(after.manuscripts, before.manuscripts);
    assert.deepEqual(after.revisions, before.revisions);
    assert.deepEqual(after.sections, before.sections);
  });

  await t.test("cross-manuscript baseline rejected by API and actual composite FK", async st => {
    const f = await fixture(st);
    const other = await manuscripts.create({ projectId: f.projectId, title: "Other manuscript" });
    const before = await snapshot();
    assert.deepEqual(await settled(() => editor.save(saveInput({ ...f, baseRevisionId: other.revisionId }))),
      { ok: false, code: "BAD_REQUEST", message: "草稿基线不属于当前文稿" });
    const badFk = await settled(() => db.insert(schema.manuscriptDrafts).values({
      projectId: f.projectId, manuscriptId: f.manuscriptId, userId: editorId, baseRevisionId: other.revisionId,
      contentHash: "a".repeat(64), lastRequestKey: randomUUID(), lastRequestHash: "b".repeat(64)
    }));
    assert.equal(badFk.ok ? "SUCCESS" : badFk.code, "ER_NO_REFERENCED_ROW_2");
    assert.deepEqual(await snapshot(), before);
  });
  t.diagnostic(`LOCK_WAITS ${lockWaits} verified real two-connection MySQL waits; external HTTP 0`);
  assert.equal(external.mock.callCount(), 0);
});
