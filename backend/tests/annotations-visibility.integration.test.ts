import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Annotations visibility requires the isolated 127.0.0.1:3307 test database");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("SW14/17 annotations visibility and atomic creation in a private MySQL clone", { skip: !enabled, timeout: 60_000 }, async t => {
  const client = await import("../src/db/client.js");
  const schema = await import("../src/db/schema.js");
  const { annotationsRouter } = await import("../src/api/annotations.js");
  const cloneName = `annotations_visibility_${randomUUID().replaceAll("-", "")}`;
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  let clonePool: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await clonePool?.end();
      await root.query(`drop database if exists \`${cloneName}\``);
      const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
      assert.deepEqual(remaining, []);
      t.diagnostic("Private annotations clone removed and absence verified; base schema/data were never written");
    } finally { await root.end(); await client.pool.end(); }
  });
  await root.query(`create database \`${cloneName}\``);
  for (const table of ["users", "resources", "user_resource_annotations", "audit_logs"]) {
    await root.query(`create table \`${cloneName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  clonePool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password",
    database: cloneName, timezone: "Z", connectionLimit: 6 });
  const db = drizzle(clonePool, { schema, mode: "default" });
  for (const method of ["query", "execute", "getConnection"] as const) {
    t.mock.method(client.pool, method, clonePool[method].bind(clonePool));
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  const [selected] = await clonePool.query<mysql.RowDataPacket[]>("select database() as name");
  assert.equal(selected[0]!.name, cloneName);
  const actors: Array<{ id: number; role: "user" | "expert" | "admin" }> = [];
  for (const [index, role] of (["user", "user", "expert", "admin"] as const).entries()) {
    const [created] = await db.insert(schema.users).values({ name: "Annotations fixture", email: `annotations-${index}@example.invalid`, role });
    actors.push({ id: Number(created.insertId), role });
  }
  const caller = (actor: typeof actors[number] | null) => annotationsRouter.createCaller({
    user: actor ? { ...actor, name: "Annotations fixture" } : null, authMethod: actor ? "local" : null
  });
  const userA = caller(actors[0]!);
  const userB = caller(actors[1]!);
  const resource = async (status: typeof schema.resources.$inferInsert.status = "published") => {
    const [created] = await db.insert(schema.resources).values({ title: `Resource ${randomUUID()}`, subject: "fixture-subject",
      resourceType: "paper", status });
    return Number(created.insertId);
  };
  const snapshot = async () => ({
    notes: await db.select().from(schema.userResourceAnnotations).orderBy(schema.userResourceAnnotations.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  const savedFor = (resourceId: number) => db.select().from(schema.userResourceAnnotations).where(eq(schema.userResourceAnnotations.resourceId, resourceId));

  await t.test("published metadata and trimmed content are retained with explicit availability", async () => {
    const resourceId = await resource();
    const note = await userA.create({ resourceId, content: "  Personal reading note  " });
    assert.deepEqual(note, { ok: true, id: note.id });
    const [stored] = await db.select().from(schema.resources).where(eq(schema.resources.id, resourceId));
    const row = (await userA.listAllMine({})).items.find(item => item.id === note.id);
    assert.deepEqual(row, { id: note.id, resourceId, resourceTitle: stored!.title, subject: "fixture-subject",
      availability: "available", content: "Personal reading note", createdAt: row?.createdAt, updatedAt: row?.updatedAt });
    assert.equal((await userB.listAllMine({})).total, 0);
  });

  for (const status of ["draft", "pending", "rejected", "archived"] as const) {
    await t.test(`${status}: keep own body/count, hide current title/subject, deny new writes for every role`, async () => {
      const resourceId = await resource();
      const note = await userA.create({ resourceId, content: `My ${status} reading note` });
      const beforeTotal = (await userA.listAllMine({})).total;
      await db.update(schema.resources).set({ status, title: "PRIVATE-TITLE-SENTINEL", subject: "PRIVATE-SUBJECT" }).where(eq(schema.resources.id, resourceId));
      const before = await snapshot();
      const result = await userA.listAllMine({});
      assert.equal(result.total, beforeTotal);
      const row = result.items.find(item => item.id === note.id);
      assert.equal(row?.content, `My ${status} reading note`);
      assert.equal(row?.resourceTitle, null);
      assert.equal(row?.subject, null);
      assert.equal((row as { availability?: string })?.availability, "unavailable");
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE-TITLE-SENTINEL|PRIVATE-SUBJECT/);
      assert.equal((await userA.listMine({ resourceId })).items[0]?.content, `My ${status} reading note`);
      for (const actor of actors) {
        await assert.rejects(caller(actor).create({ resourceId, content: "Must not persist" }), { code: "NOT_FOUND", message: "资源不存在或尚未公开" });
      }
      assert.deepEqual(await snapshot(), before);
    });
  }

  await t.test("pagination retains hidden and orphaned notes with stable totals and no duplicates", async () => {
    const expected: number[] = [];
    const stamp = new Date("2026-01-01T00:00:00Z");
    for (let index = 0; index < 23; index++) {
      const resourceId = index === 22 ? 999999 : await resource(index % 2 ? "archived" : "published");
      const [note] = await db.insert(schema.userResourceAnnotations).values({ userId: actors[1]!.id, resourceId,
        content: `Pagination note ${index}`, createdAt: stamp, updatedAt: stamp });
      expected.unshift(Number(note.insertId));
    }
    const before = await snapshot();
    const ids: number[] = [];
    for (let page = 1; page <= 5; page++) {
      const result = await userB.listAllMine({ page, pageSize: 5 });
      assert.equal(result.total, 23);
      assert.equal(result.page, page);
      assert.equal(result.pageSize, 5);
      assert.deepEqual(result.items.map(row => row.id), expected.slice((page - 1) * 5, page * 5));
      ids.push(...result.items.map(row => row.id));
    }
    assert.deepEqual(ids, expected);
    assert.equal(new Set(ids).size, 23);
    const orphan = (await userB.listAllMine({ pageSize: 1 })).items[0];
    assert.equal(orphan?.resourceId, 999999);
    assert.equal(orphan?.resourceTitle, null);
    assert.equal(orphan?.subject, null);
    assert.equal((orphan as { availability?: string })?.availability, "unavailable");
    assert.deepEqual((await userB.listAllMine({ page: 6, pageSize: 5 })).items, []);
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("owners can edit/delete unavailable notes; peers, experts and admins cannot read/edit/delete them", async () => {
    const resourceId = await resource();
    const created = await userA.create({ resourceId, content: "Original personal body" });
    await db.update(schema.resources).set({ status: "archived" }).where(eq(schema.resources.id, resourceId));
    const before = await snapshot();
    for (const actor of actors.slice(1)) {
      const peer = caller(actor);
      assert.deepEqual((await peer.listMine({ resourceId })).items, []);
      assert.equal((await peer.listAllMine({ pageSize: 50 })).items.some(row => row.id === created.id), false);
      await assert.rejects(peer.update({ id: created.id, content: "Cross-user edit" }), { code: "NOT_FOUND" });
      await assert.rejects(peer.remove({ id: created.id }), { code: "NOT_FOUND" });
    }
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await userA.update({ id: created.id, content: "  Updated personal body  " }), { ok: true, id: created.id });
    assert.equal((await userA.listMine({ resourceId })).items[0]?.content, "Updated personal body");
    await db.update(schema.resources).set({ status: "published", title: "Newly published title" }).where(eq(schema.resources.id, resourceId));
    assert.equal((await userA.listAllMine({ pageSize: 50 })).items.find(row => row.id === created.id)?.resourceTitle, "Newly published title");
    await db.delete(schema.resources).where(eq(schema.resources.id, resourceId));
    await userA.update({ id: created.id, content: "Orphan body still editable" });
    assert.equal((await userA.listMine({ resourceId })).items[0]?.content, "Orphan body still editable");
    const total = (await userA.listAllMine({})).total;
    assert.deepEqual(await userA.remove({ id: created.id }), { ok: true, id: created.id });
    assert.equal((await userA.listAllMine({})).total, total - 1);
    assert.deepEqual(await savedFor(resourceId), []);
  });

  await t.test("anonymous, absent, malformed and mass-assignment requests reject without side effects", async () => {
    const resourceId = await resource();
    const before = await snapshot();
    const anon = caller(null);
    for (const invoke of [() => anon.listMine({ resourceId }), () => anon.listAllMine({}),
      () => anon.create({ resourceId, content: "Anonymous body" }), () => anon.update({ id: 1, content: "Anonymous edit" }), () => anon.remove({ id: 1 })]) {
      await assert.rejects(invoke(), { code: "UNAUTHORIZED" });
    }
    await assert.rejects(userA.create({ resourceId: 999999, content: "Missing resource" }), { code: "NOT_FOUND", message: "资源不存在或尚未公开" });
    for (const content of ["", "   ", "x".repeat(4001)]) {
      await assert.rejects(userA.create({ resourceId, content }), { code: "BAD_REQUEST" });
    }
    for (const invalid of [{ userId: actors[1]!.id }, { status: "published" }, { role: "admin" }, { availability: "available" }]) {
      await assert.rejects(userA.create({ resourceId, content: "Invalid extra field", ...invalid } as never), { code: "BAD_REQUEST" });
    }
    for (const resourceId of [0, -1, 1.5, "1", null]) {
      await assert.rejects(userA.create({ resourceId, content: "Invalid ID" } as never), { code: "BAD_REQUEST" });
    }
    assert.deepEqual(await snapshot(), before);
  });

  async function waitForBlockedWriter(blockerId: number, settled: () => boolean) {
    const deadline = Date.now() + 5_000;
    do {
      const [waits] = await root.query<mysql.RowDataPacket[]>(
        `select w.REQUESTING_THREAD_ID from performance_schema.data_lock_waits w
         inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
         where b.PROCESSLIST_ID = ?`, [blockerId]);
      if (waits.length) return;
      assert.equal(settled(), false, "Competing operation must wait for the published resource row lock");
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail("Expected a real InnoDB row-lock wait within five seconds");
  }

  // Both transports are instrumented so the pre-fix autocommit path is a real counterexample.
  function interceptQueries(st: TestContext, afterQuery: (sql: string, connectionId: number) => Promise<void>) {
    const direct = client.pool.query.bind(client.pool);
    st.mock.method(client.pool, "query", async (options: any, values: any) => {
      const result = await direct(options, values);
      await afterQuery(typeof options === "string" ? options : options.sql, 0);
      return result;
    });
    const acquire = client.pool.getConnection.bind(client.pool);
    st.mock.method(client.pool, "getConnection", async () => {
      const connection = await acquire();
      const query = connection.query.bind(connection);
      st.mock.method(connection, "query", async (options: any, values: any) => {
        const result = await query(options, values);
        await afterQuery(typeof options === "string" ? options : options.sql, connection.threadId);
        return result;
      });
      return connection;
    });
  }

  await t.test("withdrawal first blocks create and then rejects with zero annotation/audit effects", async () => {
    const resourceId = await resource();
    const before = await snapshot();
    const writer = await clonePool!.getConnection();
    let pending: Promise<{ value?: unknown; error?: { code: string } }> | undefined;
    let settled = false;
    try {
      await writer.beginTransaction();
      await writer.query("update resources set status = 'archived' where id = ?", [resourceId]);
      pending = userA.create({ resourceId, content: "Concurrent note" }).then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
      await waitForBlockedWriter(writer.threadId, () => settled);
      await writer.commit();
      assert.equal((await pending).error?.code, "NOT_FOUND");
      assert.deepEqual(await snapshot(), before);
    } finally {
      await writer.rollback();
      writer.release();
      await pending;
    }
  });

  await t.test("create first holds publication until commit; later withdrawal preserves body and hides metadata", async st => {
    const resourceId = await resource();
    const reached = deferred();
    const release = deferred();
    let blockerId = 0;
    interceptQueries(st, async (sql, connectionId) => {
      if (/^select .* from `resources`/.test(sql)) {
        blockerId = connectionId;
        reached.resolve();
        await release.promise;
      }
    });
    const pending = userA.create({ resourceId, content: "Note committed while public" });
    const writer = await clonePool!.getConnection();
    let withdrawal: Promise<unknown> | undefined;
    let settled = false;
    try {
      await Promise.race([reached.promise, pending.then(() => { throw new Error("Missing visibility checkpoint"); })]);
      await writer.beginTransaction();
      withdrawal = writer.query("update resources set status = 'archived' where id = ?", [resourceId])
        .then(value => { settled = true; return value; });
      await waitForBlockedWriter(blockerId, () => settled);
      release.resolve();
      const created = await pending;
      await withdrawal;
      await writer.commit();
      assert.equal((await savedFor(resourceId)).length, 1);
      const row = (await userA.listAllMine({ pageSize: 50 })).items.find(item => item.id === created.id);
      assert.equal(row?.content, "Note committed while public");
      assert.equal(row?.resourceTitle, null);
      assert.equal((row as { availability?: string })?.availability, "unavailable");
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      await withdrawal?.catch(() => undefined);
      await writer.rollback();
      writer.release();
    }
  });

  await t.test("failure after insert rolls back the body and releases the lock for a retry", async st => {
    const resourceId = await resource();
    const before = await snapshot();
    let injected = false;
    interceptQueries(st, async sql => {
      if (sql.startsWith("insert into `user_resource_annotations`") && !injected) {
        injected = true;
        throw new Error("Annotations rollback fixture");
      }
    });
    await assert.rejects(userA.create({ resourceId, content: "Rollback body" }));
    assert.equal(injected, true);
    assert.deepEqual(await snapshot(), before);
    await userA.create({ resourceId, content: "Retry body" });
    assert.equal((await savedFor(resourceId)).length, 1);
  });
});
