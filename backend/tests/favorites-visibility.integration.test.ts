import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Favorites integration requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("favorites visibility, isolation and race protection use a private MySQL clone", { skip: !enabled, timeout: 60_000 }, async (t) => {
  const client = await import("../src/db/client.js");
  const schema = await import("../src/db/schema.js");
  const { favoritesRouter } = await import("../src/api/favorites.js");
  const cloneName = `favorites_visibility_${randomUUID().replaceAll("-", "")}`;
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  let clonePool: mysql.Pool | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await clonePool?.end();
      await root.query(`drop database if exists \`${cloneName}\``);
      const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
      assert.deepEqual(remaining, []);
      t.diagnostic("Private favorites clone removed; base schema/data were never written");
    } finally { await root.end(); await client.pool.end(); }
  });
  await root.query(`create database \`${cloneName}\``);
  for (const table of ["users", "resources", "resource_favorites", "audit_logs"]) {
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
    const [created] = await db.insert(schema.users).values({ name: "Favorites fixture", email: `favorites-${index}@example.invalid`, role });
    actors.push({ id: Number(created.insertId), role });
  }
  const caller = (actor: typeof actors[number] | null) => favoritesRouter.createCaller({
    user: actor ? { ...actor, name: "Favorites fixture" } : null, authMethod: actor ? "local" : null
  });
  const userA = caller(actors[0]!);
  const userB = caller(actors[1]!);
  const snapshot = async () => ({
    favorites: await db.select().from(schema.resourceFavorites).orderBy(schema.resourceFavorites.id),
    audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
  });
  type Status = typeof schema.resources.$inferInsert.status;
  const resource = async (status: Status = "published") => {
    const [created] = await db.insert(schema.resources).values({ title: `Favorites ${randomUUID()}`, subject: "fixture-subject",
      resourceType: "paper", status, author: "Fixture author", sourceName: "Fixture source" });
    return Number(created.insertId);
  };
  const savedFor = (resourceId: number) => db.select().from(schema.resourceFavorites).where(eq(schema.resourceFavorites.resourceId, resourceId));

  await t.test("published add/remove responses and per-user ownership stay compatible, including duplicate adds", async () => {
    const id = await resource();
    const first = await userA.add({ id });
    assert.deepEqual(first, { ok: true, id: first.id, alreadyExisted: false });
    const beforeRepeat = await snapshot();
    assert.deepEqual(await userA.add({ id }), { ok: true, id: first.id, alreadyExisted: true });
    assert.deepEqual(await snapshot(), beforeRepeat, "Repeat adds must preserve the ID and original creation time");
    assert.deepEqual((await userB.listMine()).items, []);
    assert.deepEqual(await userB.remove({ id }), { ok: true, id });
    assert.equal((await userA.listMine()).items[0]!.id, first.id);
    const second = await userB.add({ id, userId: actors[0]!.id, role: "admin" } as never);
    assert.notEqual(second.id, first.id);
    assert.deepEqual((await savedFor(id)).map(row => row.userId).sort(), [actors[0]!.id, actors[1]!.id].sort());
    await userA.remove({ id });
    await userA.remove({ id });
    assert.equal((await userB.listMine()).items[0]!.id, second.id);
    await userB.remove({ id });
  });

  await t.test("all hidden statuses and absent IDs return the same NOT_FOUND without favorite/audit side effects", async () => {
    for (const status of ["draft", "pending", "rejected", "archived"] as const) {
      const id = await resource(status);
      for (const legacy of [false, true]) {
        if (legacy) await db.insert(schema.resourceFavorites).values(actors.map(actor => ({ userId: actor.id, resourceId: id })));
        const before = await snapshot();
        for (const actor of actors) {
          await assert.rejects(caller(actor).add({ id }), { code: "NOT_FOUND", message: "资源不存在" });
          assert.equal((await caller(actor).listMine()).items.some(row => row.resourceId === id), false);
        }
        assert.deepEqual(await snapshot(), before);
      }
    }
    const before = await snapshot();
    await assert.rejects(userA.add({ id: 999999 }), { code: "NOT_FOUND", message: "资源不存在" });
    await assert.rejects(caller(null).add({ id: 999999 }), { code: "UNAUTHORIZED" });
    await assert.rejects(caller(null).listMine(), { code: "UNAUTHORIZED" });
    await assert.rejects(caller(null).remove({ id: 999999 }), { code: "UNAUTHORIZED" });
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("unpaginated lists retain every visible favorite, hide withdrawn rows without shells, and preserve removability", async () => {
    const expected: number[] = [];
    for (let index = 0; index < 105; index++) {
      const id = await resource();
      await userA.add({ id });
      expected.push(id);
    }
    const withdrawn = expected.pop()!;
    await db.update(schema.resources).set({ status: "archived" }).where(eq(schema.resources.id, withdrawn));
    const before = await snapshot();
    const result = await userA.listMine();
    assert.deepEqual(Object.keys(result), ["items"]);
    assert.deepEqual(result.items.map(row => row.resourceId).sort((a, b) => a - b), expected);
    assert.ok(result.items.every(row => row.title && row.author && row.subject && row.resourceType));
    assert.deepEqual(await snapshot(), before);
    await assert.rejects(userA.add({ id: withdrawn }), { code: "NOT_FOUND" });
    assert.deepEqual(await snapshot(), before);
    await userA.remove({ id: withdrawn });
    assert.deepEqual(await savedFor(withdrawn), []);
  });

  await t.test("concurrent duplicate additions succeed with one durable relationship", async () => {
    const id = await resource();
    const results = await Promise.all(Array.from({ length: 12 }, () => userA.add({ id })));
    assert.equal(results.filter(result => !result.alreadyExisted).length, 1);
    assert.equal(new Set(results.map(result => result.id)).size, 1);
    assert.equal((await savedFor(id)).length, 1);
    const sharedId = await resource();
    const shared = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? userA : userB).add({ id: sharedId })));
    assert.equal(shared.filter(result => !result.alreadyExisted).length, 2);
    assert.equal(new Set(shared.map(result => result.id)).size, 2);
    assert.deepEqual((await savedFor(sharedId)).map(row => row.userId).sort(), actors.slice(0, 2).map(actor => actor.id).sort());
  });

  await t.test("republishing restores the existing favorite with current metadata and original identity", async () => {
    const id = await resource();
    const added = await userA.add({ id });
    const original = await savedFor(id);
    await db.update(schema.resources).set({ status: "archived", title: "Revised fixture title" }).where(eq(schema.resources.id, id));
    assert.equal((await userA.listMine()).items.some(row => row.resourceId === id), false);
    await db.update(schema.resources).set({ status: "published" }).where(eq(schema.resources.id, id));
    const restored = (await userA.listMine()).items.find(row => row.resourceId === id);
    assert.equal(restored?.id, added.id);
    assert.equal(restored?.title, "Revised fixture title");
    assert.deepEqual(await userA.add({ id }), { ok: true, id: added.id, alreadyExisted: true });
    assert.deepEqual(await savedFor(id), original);
  });

  await t.test("simultaneous additions of different resources do not deadlock on an empty favorites index range", async (st) => {
    const ids = [await resource(), await resource()];
    const reached = deferred();
    const release = deferred();
    let reads = 0;
    interceptConnection(st, async sql => {
      if (/^select .* from `resource_favorites`/.test(sql)) {
        if (++reads === ids.length) reached.resolve();
        await release.promise;
      }
    });
    const pending = Promise.allSettled(ids.map(id => userA.add({ id })));
    try {
      await Promise.race([reached.promise, delay(5_000, undefined, { ref: false }).then(() => {
        throw new Error("Concurrent favorites queries did not reach their checkpoint");
      })]);
      release.resolve();
      const results = await pending;
      for (const result of results) {
        if (result.status !== "rejected") continue;
        const codes: string[] = [];
        let error = result.reason;
        for (let depth = 0; depth < 6 && error && typeof error === "object"; depth++, error = error.cause) {
          if (typeof error.code === "string") codes.push(error.code);
        }
        st.diagnostic(JSON.stringify({ concurrentAddErrorCodes: codes }));
      }
      assert.deepEqual(results.map(result => result.status), ["fulfilled", "fulfilled"],
        "Independent resources must not fail with an InnoDB gap-lock deadlock");
      for (const id of ids) assert.equal((await savedFor(id)).length, 1);
    } finally {
      release.resolve();
      await pending;
    }
  });

  async function waitForBlockedWriter(blockerId: number, settled: () => boolean) {
    const deadline = Date.now() + 5_000;
    do {
      const [waits] = await root.query<mysql.RowDataPacket[]>(
        `select w.REQUESTING_THREAD_ID from performance_schema.data_lock_waits w
         inner join performance_schema.threads b on b.THREAD_ID = w.BLOCKING_THREAD_ID
         where b.PROCESSLIST_ID = ?`, [blockerId]);
      if (waits.length) return;
      assert.equal(settled(), false, "The competing operation must actually wait for the resource lock");
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail("Expected a real InnoDB row-lock wait within five seconds");
  }

  await t.test("unpublishing first makes a concurrent add wait, then reject without any write", async () => {
    const id = await resource();
    const before = await snapshot();
    const writer = await clonePool!.getConnection();
    let pending: Promise<unknown> | undefined;
    let settled = false;
    try {
      await writer.beginTransaction();
      await writer.query("update resources set status = 'archived' where id = ?", [id]);
      pending = userA.add({ id }).then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
      await waitForBlockedWriter(writer.threadId, () => settled);
      await writer.commit();
      const outcome = await pending as { error?: { code: string }; value?: unknown };
      assert.equal(outcome.error?.code, "NOT_FOUND");
      assert.equal(outcome.value, undefined);
      assert.deepEqual(await snapshot(), before);
    } finally {
      await writer.rollback();
      writer.release();
      await pending;
    }
  });

  function interceptConnection(st: TestContext, afterQuery: (sql: string, connection: mysql.PoolConnection) => Promise<void>) {
    const acquire = client.pool.getConnection.bind(client.pool);
    st.mock.method(client.pool, "getConnection", async () => {
      const connection = await acquire();
      const query = connection.query.bind(connection);
      st.mock.method(connection, "query", async (options: any, values: any) => {
        const result = await query(options, values);
        await afterQuery(typeof options === "string" ? options : options.sql, connection);
        return result;
      });
      return connection;
    });
  }

  await t.test("adding first holds visibility through commit; a waiting withdrawal then hides the saved relationship", async (st) => {
    const id = await resource();
    const reached = deferred();
    const release = deferred();
    let blockerId = 0;
    interceptConnection(st, async (sql, connection) => {
      if (/^select .* from `resources`/.test(sql)) {
        blockerId = connection.threadId;
        reached.resolve();
        await release.promise;
      }
    });
    const pending = userA.add({ id });
    const writer = await clonePool!.getConnection();
    let withdrawal: Promise<unknown> | undefined;
    let settled = false;
    try {
      await Promise.race([reached.promise, pending.then(() => { throw new Error("Add finished before the visibility checkpoint"); })]);
      await writer.beginTransaction();
      withdrawal = writer.query("update resources set status = 'archived' where id = ?", [id])
        .then(value => { settled = true; return value; });
      await waitForBlockedWriter(blockerId, () => settled);
      release.resolve();
      assert.equal((await pending).alreadyExisted, false);
      await withdrawal;
      await writer.commit();
      assert.equal((await savedFor(id)).length, 1);
      assert.equal((await userA.listMine()).items.some(row => row.resourceId === id), false);
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      await withdrawal?.catch(() => undefined);
      await writer.rollback();
      writer.release();
    }
  });

  await t.test("an error after a real insert rolls back the relationship and releases its lock", async (st) => {
    const id = await resource();
    const before = await snapshot();
    let injected = false;
    interceptConnection(st, async (sql) => {
      if (sql.startsWith("insert into `resource_favorites`") && !injected) {
        injected = true;
        throw new Error("Favorites transaction rollback fixture");
      }
    });
    await assert.rejects(userA.add({ id }));
    assert.equal(injected, true);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await userA.add({ id })).alreadyExisted, false);
    assert.equal((await savedFor(id)).length, 1);
  });

  assert.deepEqual(await db.select().from(schema.auditLogs), [], "Favorites operations must not introduce audit writes");
  assert.equal((await db.select().from(schema.resourceFavorites).where(and(
    eq(schema.resourceFavorites.userId, actors[0]!.id), eq(schema.resourceFavorites.resourceId, 999999)
  ))).length, 0);
});
