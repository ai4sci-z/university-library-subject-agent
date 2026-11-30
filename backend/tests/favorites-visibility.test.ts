import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { favoritesRouter } from "../src/api/favorites.js";
import { pool } from "../src/db/client.js";

after(async () => { await pool.end(); });

function fixture(t: TestContext) {
  const memory = new DatabaseSync(":memory:");
  memory.exec(`
    CREATE TABLE resources (id INTEGER PRIMARY KEY, title TEXT, subject TEXT,
      resource_type TEXT, author TEXT, status TEXT NOT NULL);
    CREATE TABLE resource_favorites (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,
      resource_id INTEGER NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(user_id, resource_id));
  `);
  t.after(() => memory.close());
  const statements: string[] = [];
  const writes: string[] = [];
  const query = async (options: string | { sql: string }, params: unknown[] = []) => {
    const sql = typeof options === "string" ? options : options.sql;
    statements.push(sql);
    if (/^(begin|commit|rollback)$/i.test(sql)) {
      memory.exec(sql);
      return [{ affectedRows: 0 }, []];
    }
    if (/^select /i.test(sql)) {
      // Execute the real predicates/projection; row locking is verified separately in MySQL.
      const select = memory.prepare(sql.replace(/ for update$/i, ""));
      const rows = select.all(...params as (string | number | null)[]) as Record<string, unknown>[];
      return [rows.map(row => Object.values(row)), []];
    }
    writes.push(sql);
    if (/^delete from `resource_favorites`/i.test(sql)) {
      const result = memory.prepare(sql).run(...params as number[]);
      return [{ affectedRows: Number(result.changes) }, []];
    }
    throw new Error("Unexpected write in visibility-only fixture");
  };
  t.mock.method(pool, "query", query as never);
  t.mock.method(pool, "execute", () => { throw new Error("Unexpected database connection"); });
  t.mock.method(pool, "getConnection", async () => ({ query, release() {} }) as never);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  const caller = (id: number | null) => favoritesRouter.createCaller({
    user: id === null ? null : { id, name: "Favorites fixture", role: "user" },
    authMethod: id === null ? null : "local"
  });
  const resource = (id: number, status = "published") => memory.prepare(
    "INSERT INTO resources VALUES (?, ?, 'fixture-subject', 'paper', 'fixture-author', ?)"
  ).run(id, `fixture-${id}`, status);
  const favorite = (id: number, userId: number, resourceId: number) => memory.prepare(
    "INSERT INTO resource_favorites VALUES (?, ?, ?, '2026-09-17 00:00:00')"
  ).run(id, userId, resourceId);
  const saved = () => memory.prepare("SELECT * FROM resource_favorites ORDER BY id").all() as Record<string, unknown>[];
  return { memory, statements, writes, caller, resource, favorite, saved };
}

for (const status of ["draft", "pending", "rejected", "archived"]) {
  for (const alreadySaved of [false, true]) {
    test(`favorites reject ${status} with existing favorite=${alreadySaved}, without writes`, async (t) => {
      const f = fixture(t);
      f.resource(10, status);
      if (alreadySaved) f.favorite(20, 1, 10);
      const before = f.saved();
      try {
        await assert.rejects(f.caller(1).add({ id: 10 }), { code: "NOT_FOUND", message: "资源不存在" });
      } finally {
        assert.deepEqual(f.saved(), before);
        assert.deepEqual(f.writes, [], "Denied requests must not attempt favorite or audit writes");
      }
    });
  }
}

test("favorites list filters hidden and orphaned rows in SQL, preserves all visible own rows", async (t) => {
  const f = fixture(t);
  const expected: number[] = [];
  const statuses = ["published", "draft", "pending", "rejected", "archived"];
  for (let id = 1; id <= 125; id++) {
    const status = statuses[id % statuses.length]!;
    f.resource(id, status);
    f.favorite(id, 1, id);
    if (status === "published") expected.push(id);
  }
  f.resource(200);
  f.favorite(200, 2, 200);
  f.favorite(201, 1, 999);
  const before = f.saved();
  const result = await f.caller(1).listMine();
  assert.deepEqual(Object.keys(result), ["items"], "Preserve the existing unpaginated response contract");
  assert.deepEqual(result.items.map(row => row.resourceId).sort((a, b) => a - b), expected);
  assert.ok(result.items.every(row => row.title && row.subject && row.resourceType));
  f.memory.prepare("UPDATE resources SET status = 'archived' WHERE id = ?").run(expected[0]!);
  assert.deepEqual((await f.caller(1).listMine()).items.map(row => row.resourceId).sort((a, b) => a - b), expected.slice(1));
  assert.deepEqual(f.saved(), before, "Listing must not delete the stored relationships");
  assert.deepEqual(f.writes, []);
});

test("anonymous and invalid favorites requests reject before SQL; absent resources remain NOT_FOUND", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.caller(null).listMine(), { code: "UNAUTHORIZED" });
  await assert.rejects(f.caller(null).add({ id: 1 }), { code: "UNAUTHORIZED" });
  await assert.rejects(f.caller(null).remove({ id: 1 }), { code: "UNAUTHORIZED" });
  for (const id of [0, -1, 1.5, "1", null]) {
    await assert.rejects(f.caller(1).add({ id } as never), { code: "BAD_REQUEST" });
    await assert.rejects(f.caller(1).remove({ id } as never), { code: "BAD_REQUEST" });
  }
  assert.deepEqual(f.statements, []);
  await assert.rejects(f.caller(1).add({ id: 999 }), { code: "NOT_FOUND", message: "资源不存在" });
  assert.deepEqual(f.writes, []);
});

test("removing a hidden favorite stays idempotent and cannot remove another user's relationship", async (t) => {
  const f = fixture(t);
  f.resource(10, "archived");
  f.favorite(20, 1, 10);
  f.favorite(21, 2, 10);
  const peer = f.saved().find(row => row.user_id === 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await f.caller(1).remove({ id: 10 }), { ok: true, id: 10 });
    assert.deepEqual(f.saved(), [peer]);
  }
});
