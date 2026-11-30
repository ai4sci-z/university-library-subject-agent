import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, scrypt } from "node:crypto";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { ConnectionOptions, RowDataPacket } from "mysql2/promise";
import { CLASSROOM_TEST_DATABASE_URL, createClassroomFixture } from "../scripts/lib/classroom-fixture.js";

const enabled = process.env.DATABASE_URL === CLASSROOM_TEST_DATABASE_URL;
const clean = { remainingAccounts: 0, remainingResources: 0, remainingAnnotations: 0 };
const scryptAsync = promisify(scrypt);

test("SW13 fixture guard rejects unsafe URLs and invalid bounds before loading database code or .env", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    let forbiddenImports = 0;
    registerHooks({ resolve(specifier, context, next) {
      if (/mysql2|drizzle-orm|(?:^|\\/)env\\.[jt]s$|\\/db\\//.test(specifier)) {
        forbiddenImports++;
        throw new Error("Fixture guard loaded database or environment code");
      }
      return next(specifier, context);
    }});
    const { CLASSROOM_TEST_DATABASE_URL: exact, createClassroomFixture: create } = await import(${JSON.stringify(new URL("../scripts/lib/classroom-fixture.ts", import.meta.url).href)});
    assert.equal(exact, "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test");
    const urls = [undefined, "", exact.replace(":3307/", ":3306/"), exact.replace("127.0.0.1", "localhost"),
      exact.replace("/subject_agent_test", "/subject_agent"), exact + "?timezone=Z", exact + "/",
      exact.replace("mysql:", "postgres:"), exact.replace("subject_agent_password", "other-password"),
      exact.replace("127.0.0.1", "192.0.2.10"), " " + exact, exact + "#test"];
    for (const url of urls) {
      if (url === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = url;
      await assert.rejects(create({ sessions: 2, resourceCount: 100 }), /exact isolated test database/);
      assert.equal(process.env.DATABASE_URL, url);
    }
    process.env.DATABASE_URL = exact;
    for (const sessions of [undefined, null, "2", 1, 101, 2.5, NaN, Infinity]) {
      await assert.rejects(create({ sessions, resourceCount: 100 }), /sessions must be an integer/);
    }
    for (const resourceCount of [undefined, null, "100", 0, 99, 10001, 100.5, NaN, Infinity]) {
      await assert.rejects(create({ sessions: 2, resourceCount }), /resourceCount must be an integer/);
    }
    await assert.rejects(create(null), /sessions must be an integer/);
    assert.equal(forbiddenImports, 0);
  `], { encoding: "utf8", timeout: 30_000, env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(result.status, 0, "The isolated guard subprocess failed");
  assert.equal(result.error, undefined);
});

async function database(t: TestContext) {
  assert.equal(process.env.DATABASE_URL, CLASSROOM_TEST_DATABASE_URL);
  const mysql = (await import("mysql2/promise")).default;
  const { drizzle } = await import("drizzle-orm/mysql2");
  const schema = await import("../src/db/schema.js");
  const orm = await import("drizzle-orm");
  const connection = await mysql.createConnection({ uri: CLASSROOM_TEST_DATABASE_URL, timezone: "Z" });
  t.after(() => connection.end());
  return { mysql, connection, db: drizzle(connection, { schema, mode: "default" }), schema, ...orm };
}

async function fixture(t: TestContext, options = { sessions: 2, resourceCount: 100 }) {
  const value = await createClassroomFixture(options);
  t.after(() => value.cleanup());
  return value;
}

function containsError(error: unknown, expected: Error): boolean {
  return error === expected || (error instanceof Error && (
    containsError(error.cause, expected)
    || (error instanceof AggregateError && error.errors.some((item) => containsError(item, expected)))
  ));
}

function queryText(query: unknown): string {
  if (typeof query === "string") return query;
  return typeof query === "object" && query !== null && "sql" in query ? String(query.sql) : "";
}

test("SW13 private3307 fixture creates ordinary accounts and query-matching published filter data", { skip: !enabled }, async (t) => {
  const { mysql, db, schema, eq, inArray, and, or, like, count } = await database(t);
  const value = await fixture(t);
  assert.equal(value.accounts.length, 2);
  assert.equal(value.resourceCount, 100);
  assert.equal(new Set(value.accounts.map((account) => account.username)).size, 2);
  assert.equal(new Set(value.accounts.map((account) => account.password)).size, 2);
  assert.equal(value.resourceIds.length, 100);
  assert.equal(new Set(value.resourceIds).size, 100);
  for (const account of value.accounts) {
    assert.ok(account.username.includes(value.marker) && account.username.length <= 80);
    assert.ok(account.password.length >= 8 && account.password.length <= 128);
    const [local] = await db.select().from(schema.localUsers).where(eq(schema.localUsers.userId, account.id));
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, account.id));
    assert.ok(local && user);
    assert.equal(local.role, "user");
    assert.equal(user.role, "user");
    assert.equal(local.status, "active");
    assert.equal(local.mustChangePassword, false);
    assert.ok(local.emailVerifiedAt);
    assert.equal(local.failedLoginCount, 0);
    assert.equal(local.sessionVersion, 1);
    assert.ok(local.username === account.username && user.name.includes(value.marker) && user.email.includes(value.marker));
    assert.ok(/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(local.passwordHash));
    const [salt, hash] = local.passwordHash.split(":");
    assert.ok(((await scryptAsync(account.password, salt!, 64)) as Buffer).toString("hex") === hash);
    for (const [table, owner] of [
      [schema.resourceFavorites, schema.resourceFavorites.userId],
      [schema.userResourceAnnotations, schema.userResourceAnnotations.userId],
      [schema.browseRecords, schema.browseRecords.userId],
      [schema.userPublications, schema.userPublications.userId],
      [schema.registrations, schema.registrations.userId],
      [schema.resourceReports, schema.resourceReports.reporterId],
      [schema.journalReviews, schema.journalReviews.userId]
    ] as const) {
      const [row] = await db.select({ value: count() }).from(table).where(eq(owner, account.id));
      assert.equal(row!.value, 0);
    }
  }
  const rows = await db.select().from(schema.resources).where(and(eq(schema.resources.status, "published"), or(
    like(schema.resources.title, `%${value.query}%`), like(schema.resources.author, `%${value.query}%`),
    like(schema.resources.description, `%${value.query}%`)
  )));
  assert.equal(rows.length, value.resourceCount);
  assert.ok(rows.every((row) => value.resourceIds.includes(row.id) && row.resourceType === "paper"
    && row.sourceName === value.marker && row.title.includes(value.marker)));
  const selected = rows.filter((row) => row.subject === value.subject);
  assert.equal(selected.length, 34);
  assert.equal(value.filteredResourceCount, selected.length);
  assert.ok(selected.length > 0 && selected.length < rows.length);
  assert.ok(selected.some((row) => row.id === value.resourceId && row.status === "published"));
  assert.ok(new Set(selected.map((row) => row.publicationYear)).size > 1);
  const connect = t.mock.method(mysql, "createConnection", async () => { throw new Error("Unsafe connection attempted"); });
  try {
    process.env.DATABASE_URL = CLASSROOM_TEST_DATABASE_URL.replace(":3307/", ":3306/");
    await assert.rejects(value.cleanup(), (error: unknown) => error instanceof Error
      && error.message === "Classroom fixture cleanup failed" && error.cause instanceof Error
      && /exact isolated test database/.test(error.cause.message));
    await assert.rejects(value.verifyAnnotations([]), /exact isolated test database/);
    assert.equal(connect.mock.callCount(), 0);
  } finally {
    process.env.DATABASE_URL = CLASSROOM_TEST_DATABASE_URL;
    connect.mock.restore();
  }
  assert.deepEqual(await value.verifyAnnotations([]), { expected: 0, actual: 0, matched: true });
  assert.deepEqual(await value.cleanup(), clean);
  assert.deepEqual(await value.cleanup(), clean);
  const [remaining] = await db.select({ value: count() }).from(schema.localUsers)
    .where(inArray(schema.localUsers.userId, value.accounts.map((account) => account.id)));
  assert.equal(remaining!.value, 0);
});

test("SW13 private3307 exact annotation multiset and cleanup preserve independent fixture data and logs", { skip: !enabled }, async (t) => {
  const { db, schema, eq, inArray, count, asc } = await database(t);
  const value = await fixture(t, { sessions: 3, resourceCount: 101 });
  const unrelated = await fixture(t);
  assert.notEqual(value.marker, unrelated.marker);
  const owner = value.accounts[0]!;
  const other = unrelated.accounts[0]!;
  const identifierHash = createHash("sha256").update(owner.username.toLowerCase()).digest("hex");
  const expected = [
    { userId: owner.id, resourceId: value.resourceId, content: `${value.marker} duplicate` },
    { userId: owner.id, resourceId: value.resourceId, content: `${value.marker} duplicate` },
    { userId: value.accounts[1]!.id, resourceId: unrelated.resourceId, content: `${value.marker} other resource` }
  ];
  await db.insert(schema.userResourceAnnotations).values(expected);
  const sentinel = { userId: other.id, resourceId: unrelated.resourceId, content: `${value.marker} unrelated owner` };
  await db.insert(schema.userResourceAnnotations).values([
    sentinel,
    { userId: other.id, resourceId: value.resourceId, content: `${value.marker} linked resource` }
  ]);
  const persisted = await db.select({ id: schema.userResourceAnnotations.id, userId: schema.userResourceAnnotations.userId,
    resourceId: schema.userResourceAnnotations.resourceId, content: schema.userResourceAnnotations.content })
    .from(schema.userResourceAnnotations).where(inArray(schema.userResourceAnnotations.userId, value.accounts.map((account) => account.id)))
    .orderBy(asc(schema.userResourceAnnotations.id));
  assert.deepEqual(await value.verifyAnnotations([...persisted].reverse()), { expected: 3, actual: 3, matched: true });
  assert.deepEqual(await value.verifyAnnotations([expected[0]!, persisted[0]!, persisted[2]!]),
    { expected: 3, actual: 3, matched: true });
  const [foreignAnnotation] = await db.select({ id: schema.userResourceAnnotations.id }).from(schema.userResourceAnnotations)
    .where(eq(schema.userResourceAnnotations.userId, other.id)).limit(1);
  assert.ok(foreignAnnotation);
  assert.deepEqual(await value.verifyAnnotations([{ ...persisted[0]!, id: foreignAnnotation.id }, ...persisted.slice(1)]),
    { expected: 3, actual: 3, matched: false });
  assert.deepEqual(await value.verifyAnnotations([persisted[0]!, persisted[0]!, persisted[2]!]),
    { expected: 3, actual: 3, matched: false });
  assert.deepEqual(await value.verifyAnnotations([{ ...persisted[0]!, content: `${value.marker} changed` }, ...persisted.slice(1)]),
    { expected: 3, actual: 3, matched: false });
  for (const id of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
    await assert.rejects(value.verifyAnnotations([{ ...expected[0]!, id } as never, ...expected.slice(1)]),
      /annotation expectations are invalid/);
  }
  assert.deepEqual(await value.verifyAnnotations([...expected].reverse()), { expected: 3, actual: 3, matched: true });
  assert.deepEqual(await value.verifyAnnotations(expected.slice(1)), { expected: 2, actual: 3, matched: false });
  assert.deepEqual(await value.verifyAnnotations([...expected, expected[0]!]), { expected: 4, actual: 3, matched: false });
  for (const change of [{ content: `${value.marker} altered` }, { userId: value.accounts[2]!.id }, { resourceId: unrelated.resourceId }]) {
    assert.deepEqual(await value.verifyAnnotations([{ ...expected[0]!, ...change }, ...expected.slice(1)]),
      { expected: 3, actual: 3, matched: false });
  }
  await db.insert(schema.resourceFavorites).values([
    { userId: owner.id, resourceId: unrelated.resourceId },
    { userId: other.id, resourceId: value.resourceId },
    { userId: other.id, resourceId: unrelated.resourceId }
  ]);
  const eventIds: number[] = [];
  for (const event of [
    { userId: owner.id, metadata: { fixtureMarker: value.marker } },
    { userId: null, metadata: { identifierHash, fixtureMarker: value.marker } },
    // Matching incidental metadata does not make a different user's event ours.
    { userId: other.id, metadata: { identifierHash, fixtureMarker: value.marker } }
  ]) {
    const [row] = await db.insert(schema.authSecurityEvents).values({ ...event, eventType: "login", outcome: "failure", requestId: value.marker });
    eventIds.push(Number(row.insertId));
  }
  await db.insert(schema.authVerificationTokens).values({ userId: owner.id, purpose: "risky_login",
    tokenHash: createHash("sha256").update(value.marker).digest("hex"), expiresAt: new Date(Date.now() + 60_000) });
  await db.insert(schema.auditLogs).values([
    { actorId: owner.id, action: "resource.search.unified", targetType: "search", requestId: value.marker },
    { actorId: other.id, action: "resource.search.unified", targetType: "search", requestId: value.marker }
  ]);
  await db.insert(schema.userProfiles).values({ userId: owner.id, bio: value.marker });
  await db.insert(schema.notifications).values({ userId: owner.id, title: value.marker, content: value.marker });
  await db.insert(schema.browseRecords).values([
    { userId: owner.id, module: "resources", itemId: `db-resource-${value.resourceId}`, title: value.marker },
    { userId: other.id, module: "resources", itemId: `db-resource-${unrelated.resourceId}`, title: value.marker }
  ]);
  await db.update(schema.localUsers).set({ sessionVersion: 9 }).where(eq(schema.localUsers.userId, owner.id));
  const ownedAccountIds = value.accounts.map((account) => account.id);
  const ownedResourceIds = [...value.resourceIds];
  // Public arrays cannot expand or erase the fixture's private cleanup ownership.
  value.accounts.length = 0;
  value.resourceIds.splice(0, value.resourceIds.length, unrelated.resourceId);
  assert.deepEqual(await value.verifyAnnotations(expected), { expected: 3, actual: 3, matched: true });
  assert.deepEqual(await Promise.all([value.cleanup(), value.cleanup()]), [clean, clean]);
  assert.deepEqual(await value.cleanup(), clean);
  assert.deepEqual(await unrelated.verifyAnnotations([sentinel]), { expected: 1, actual: 1, matched: true });
  for (const [table, ownerColumn] of [
    [schema.localUsers, schema.localUsers.userId], [schema.users, schema.users.id],
    [schema.authVerificationTokens, schema.authVerificationTokens.userId],
    [schema.userProfiles, schema.userProfiles.userId], [schema.notifications, schema.notifications.userId],
    [schema.auditLogs, schema.auditLogs.actorId], [schema.resourceFavorites, schema.resourceFavorites.userId],
    [schema.browseRecords, schema.browseRecords.userId]
  ] as const) {
    const [row] = await db.select({ value: count() }).from(table).where(inArray(ownerColumn, ownedAccountIds));
    assert.equal(row!.value, 0);
  }
  const events = await db.select({ id: schema.authSecurityEvents.id }).from(schema.authSecurityEvents)
    .where(inArray(schema.authSecurityEvents.id, eventIds));
  assert.ok(events.length === 1 && events[0]!.id === eventIds[2]);
  const [remainingResources] = await db.select({ value: count() }).from(schema.resources)
    .where(inArray(schema.resources.id, ownedResourceIds));
  assert.equal(remainingResources!.value, 0);
  const [untouchedResources] = await db.select({ value: count() }).from(schema.resources)
    .where(inArray(schema.resources.id, unrelated.resourceIds));
  assert.equal(untouchedResources!.value, unrelated.resourceCount);
  const [untouchedAudit] = await db.select({ value: count() }).from(schema.auditLogs).where(eq(schema.auditLogs.actorId, other.id));
  const [untouchedFavorite] = await db.select({ value: count() }).from(schema.resourceFavorites).where(eq(schema.resourceFavorites.userId, other.id));
  const [untouchedBrowse] = await db.select({ value: count() }).from(schema.browseRecords).where(eq(schema.browseRecords.userId, other.id));
  assert.equal(untouchedAudit!.value, 1);
  assert.equal(untouchedFavorite!.value, 1);
  assert.equal(untouchedBrowse!.value, 1);
});

test("SW13 private3307 failed cleanup rolls back, preserves causes, and can be retried", { skip: !enabled }, async (t) => {
  const { mysql, db, schema } = await database(t);
  const value = await fixture(t);
  const annotation = { userId: value.accounts[0]!.id, resourceId: value.resourceId, content: `${value.marker} retry` };
  await db.insert(schema.userResourceAnnotations).values(annotation);
  const mutationFailure = new Error("private mutation detail");
  const closeFailure = new Error("private connection detail");
  const connect = mysql.createConnection.bind(mysql);
  const injection = t.mock.method(mysql, "createConnection", async (options: ConnectionOptions) => {
    const connection = await connect(options);
    const query = connection.query.bind(connection);
    connection.query = (async (...args: Parameters<typeof query>) => {
      if (/^delete from `resource_favorites`/i.test(queryText(args[0]))) throw mutationFailure;
      return query(...args);
    }) as typeof connection.query;
    const end = connection.end.bind(connection);
    connection.end = async () => { await end(); throw closeFailure; };
    return connection;
  });
  try {
    await assert.rejects(value.cleanup(), (error: unknown) => error instanceof Error
      && error.message === "Classroom fixture cleanup failed"
      && containsError(error, mutationFailure) && containsError(error, closeFailure));
  } finally {
    injection.mock.restore();
  }
  assert.deepEqual(await value.verifyAnnotations([annotation]), { expected: 1, actual: 1, matched: true });
  assert.deepEqual(await value.cleanup(), clean);
  assert.deepEqual(await value.cleanup(), clean);
});

test("SW13 private3307 partial creation and uncertain commit clean up without hiding primary failures", { skip: !enabled }, async (t) => {
  const { mysql, connection: observer } = await database(t);
  for (const mode of ["batch", "rollback", "cleanup", "committed-close"] as const) {
    await t.test(mode, async (subtest) => {
      const original = new Error("private creation detail");
      const secondary = new Error("private secondary detail");
      const connect = mysql.createConnection.bind(mysql);
      let connections = 0;
      let resourceBatches = 0;
      let marker: string | undefined;
      const accountIds: number[] = [];
      const injection = subtest.mock.method(mysql, "createConnection", async (options: ConnectionOptions) => {
        const connection = await connect(options);
        const ordinal = ++connections;
        const query = connection.query.bind(connection);
        connection.query = (async (...args: Parameters<typeof query>) => {
          const sql = queryText(args[0]);
          if (ordinal > 1 && mode === "cleanup" && /^delete from /i.test(sql)) throw secondary;
          const result = await query(...args);
          if (ordinal === 1 && /^insert into `users`/i.test(sql)) {
            const params = args[1] as unknown[];
            const name = params.find((value) => typeof value === "string" && /^sw13-[a-f0-9-]+-1$/.test(value));
            if (typeof name === "string") marker = name.slice(0, -2);
            accountIds.push(Number((result[0] as { insertId: number }).insertId));
          }
          if (ordinal === 1 && /^insert into `resources`/i.test(sql)) {
            resourceBatches++;
            if (mode !== "committed-close" && resourceBatches === 2) throw original;
          }
          return result;
        }) as typeof connection.query;
        if (ordinal === 1 && mode === "rollback") {
          const rollback = connection.rollback.bind(connection);
          connection.rollback = async () => { await rollback(); throw secondary; };
        }
        if (ordinal === 1 && mode === "committed-close") {
          const end = connection.end.bind(connection);
          connection.end = async () => { await end(); throw original; };
        }
        return connection;
      });
      try {
        await assert.rejects(createClassroomFixture({ sessions: 2, resourceCount: 501 }), (error: unknown) =>
          containsError(error, original) && (!["rollback", "cleanup"].includes(mode) || containsError(error, secondary)));
      } finally {
        injection.mock.restore();
      }
      assert.ok(marker);
      assert.equal(accountIds.length, 2);
      assert.ok(resourceBatches >= 2);
      const [users] = await observer.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM users WHERE id IN (?)", [accountIds]);
      const [locals] = await observer.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM local_users WHERE user_id IN (?)", [accountIds]);
      const [resources] = await observer.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM resources WHERE source_name = ?", [marker]);
      assert.equal(Number(users[0]!.total), 0);
      assert.equal(Number(locals[0]!.total), 0);
      assert.equal(Number(resources[0]!.total), 0);
    });
  }
});

test("SW13 private3307 fixture supports maximum session and resource bounds", { skip: !enabled, timeout: 90_000 }, async (t) => {
  const value = await fixture(t, { sessions: 100, resourceCount: 10_000 });
  assert.equal(value.accounts.length, 100);
  assert.equal(new Set(value.accounts.map((account) => account.id)).size, 100);
  assert.equal(value.resourceIds.length, 10_000);
  assert.equal(value.filteredResourceCount, 3_334);
  assert.equal(new Set(value.resourceIds).size, 10_000);
  assert.deepEqual(await value.cleanup(), clean);
});
