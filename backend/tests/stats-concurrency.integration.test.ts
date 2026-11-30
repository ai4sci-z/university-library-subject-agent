import assert from "node:assert/strict";
import { test } from "node:test";
import { CLASSROOM_TEST_DATABASE_URL, createClassroomFixture, type ClassroomFixture } from "../scripts/lib/classroom-fixture.js";

const enabled = process.env.DATABASE_URL === CLASSROOM_TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Stats concurrency requires the exact isolated test database on 127.0.0.1:3307");
}

test("SW13 private3307 stats and annotation pagination serve 80 independent callers at default pool limits", {
  skip: !enabled,
  timeout: 60_000
}, async (t) => {
  assert.equal(process.env.DATABASE_URL, CLASSROOM_TEST_DATABASE_URL);
  const previousPoolSize = process.env.DB_POOL_SIZE;
  const previousQueueLimit = process.env.DB_QUEUE_LIMIT;
  // Pin the defaults before the application client loads, including when .env contains overrides.
  process.env.DB_POOL_SIZE = "20";
  process.env.DB_QUEUE_LIMIT = "100";
  const { db, pool } = await import("../src/db/client.js");
  let fixture: ClassroomFixture | undefined;
  const eventIds: number[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    try {
      if (fixture) {
        const schema = await import("../src/db/schema.js");
        const { inArray } = await import("drizzle-orm");
        const accountIds = fixture.accounts.map((account) => account.id);
        await db.transaction(async (tx) => {
          await tx.delete(schema.userPublications).where(inArray(schema.userPublications.userId, accountIds));
          await tx.delete(schema.registrations).where(inArray(schema.registrations.userId, accountIds));
          await tx.delete(schema.resourceReports).where(inArray(schema.resourceReports.reporterId, accountIds));
          await tx.delete(schema.journalReviews).where(inArray(schema.journalReviews.userId, accountIds));
          if (eventIds.length) await tx.delete(schema.events).where(inArray(schema.events.id, eventIds));
        });
      }
    } catch (error) { errors.push(error); }
    try {
      if (fixture) assert.deepEqual(await fixture.cleanup(), {
        remainingAccounts: 0, remainingResources: 0, remainingAnnotations: 0
      });
    } catch (error) { errors.push(error); }
    try { await pool.end(); } catch (error) { errors.push(error); }
    if (previousPoolSize === undefined) delete process.env.DB_POOL_SIZE; else process.env.DB_POOL_SIZE = previousPoolSize;
    if (previousQueueLimit === undefined) delete process.env.DB_QUEUE_LIMIT; else process.env.DB_QUEUE_LIMIT = previousQueueLimit;
    if (errors.length) throw new AggregateError(errors, "Stats concurrency cleanup failed");
  });

  const poolConfig = (pool as unknown as { pool: { config: { connectionLimit: number; queueLimit: number } } }).pool.config;
  assert.equal(poolConfig.connectionLimit, 20);
  assert.equal(poolConfig.queueLimit, 100);
  const { appRouter } = await import("../src/api/root.js");
  const schema = await import("../src/db/schema.js");
  const { eq, inArray } = await import("drizzle-orm");
  fixture = await createClassroomFixture({ sessions: 80, resourceCount: 100 });
  const { accounts, marker, resourceId, resourceIds, subject } = fixture;
  const callers = accounts.map((account) => appRouter.createCaller({
    user: { id: account.id, name: account.username, role: "user", sessionVersion: 1 },
    authMethod: "local",
    requestId: marker
  }));
  assert.equal(callers.length, 80);
  assert.equal(new Set(accounts.map((account) => account.id)).size, 80);
  const zero = { favorites: 0, annotations: 0, browsed: 0, publications: 0, registrations: 0, reports: 0, journalReviews: 0 };
  type Counts = typeof zero;

  async function concurrentCalls<T>(operation: (caller: typeof callers[number]) => Promise<T>, stage: string): Promise<T[]> {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    let inFlight = 0;
    let peak = 0;
    const requests = callers.map(async (caller) => {
      await barrier;
      peak = Math.max(peak, ++inFlight);
      try { return await operation(caller); }
      finally { inFlight--; }
    });
    release();
    // Drain every request before asserting or cleaning up, including on the old queue-overflow path.
    const results = await Promise.allSettled(requests);
    assert.equal(peak, 80, "Every account must participate in the same concurrent refresh");
    assert.equal(results.filter((result) => result.status === "rejected").length, 0, `${stage}: no calls may reject`);
    return results.map((result) => {
      assert.ok(result.status === "fulfilled");
      return result.value;
    });
  }

  async function refresh(expected: Counts[], stage: string) {
    const results = await concurrentCalls((caller) => caller.stats.overview(), stage);
    for (let index = 0; index < results.length; index++) {
      const result = results[index]!;
      assert.deepEqual(result, expected[index], `${stage}: per-user seven-field counts must match`);
      assert.ok(Object.values(result).every((value) => Number.isSafeInteger(value) && value >= 0));
    }
  }

  await refresh(accounts.map(() => ({ ...zero })), "fresh accounts");
  const anonymous = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  await assert.rejects(anonymous.stats.overview(), { code: "UNAUTHORIZED" });
  await assert.rejects(anonymous.annotations.listAllMine({ page: 1, pageSize: 5 }), { code: "UNAUTHORIZED" });

  const expected = accounts.map((_, index): Counts => ({
    favorites: index % 4,
    annotations: index + 1,
    browsed: (index + 1) % 5,
    publications: (index + 2) % 3,
    registrations: index % 3,
    reports: (index + 1) % 4,
    journalReviews: (index + 2) % 4
  }));
  const annotationTimestamp = new Date("2026-01-02T03:04:05Z");
  const annotations = accounts.flatMap((account, index) => Array.from({ length: expected[index]!.annotations }, (_, ordinal) => ({
    userId: account.id, resourceId, content: `${marker} stats-${index}-${ordinal}`,
    createdAt: annotationTimestamp, updatedAt: annotationTimestamp
  })));
  const favorites = accounts.flatMap((account, index) => Array.from({ length: expected[index]!.favorites }, (_, ordinal) => ({
    userId: account.id, resourceId: resourceIds[ordinal]!
  })));
  const browsed = accounts.flatMap((account, index) => Array.from({ length: expected[index]!.browsed }, (_, ordinal) => ({
    userId: account.id, module: "resources", itemId: `db-resource-${resourceIds[ordinal]!}`, title: marker
  })));
  const publications = accounts.flatMap((account, index) => Array.from({ length: expected[index]!.publications }, (_, ordinal) => ({
    userId: account.id, title: `${marker} publication-${ordinal}`, publicationType: "paper", subject
  })));
  const reports = accounts.flatMap((account, index) => Array.from({ length: expected[index]!.reports }, () => ({
    reporterId: account.id, resourceId, reason: marker
  })));
  const reviews = accounts.flatMap((account, index) => Array.from({ length: expected[index]!.journalReviews }, () => ({
    userId: account.id, userName: account.username, journalName: marker
  })));

  await db.transaction(async (tx) => {
    for (let index = 0; index < 2; index++) {
      const [event] = await tx.insert(schema.events).values({ title: `${marker} event-${index}`, eventType: "seminar",
        subject, location: marker, startsAt: new Date("2026-01-01T00:00:00Z") });
      eventIds.push(Number(event.insertId));
    }
    for (let offset = 0; offset < annotations.length; offset += 400) {
      await tx.insert(schema.userResourceAnnotations).values(annotations.slice(offset, offset + 400));
    }
    await tx.insert(schema.resourceFavorites).values(favorites);
    await tx.insert(schema.browseRecords).values(browsed);
    await tx.insert(schema.userPublications).values(publications);
    await tx.insert(schema.resourceReports).values(reports);
    await tx.insert(schema.journalReviews).values(reviews);
    await tx.insert(schema.registrations).values(accounts.flatMap((account, index) =>
      Array.from({ length: expected[index]!.registrations }, (_, ordinal) => ({
        userId: account.id, eventId: eventIds[ordinal]!, userName: account.username,
        userEmail: `${account.username}@example.invalid`, note: marker
      }))));
  });
  assert.equal(annotations.length, 3_240);
  assert.deepEqual(await fixture.verifyAnnotations(annotations), { expected: 3_240, actual: 3_240, matched: true });
  await refresh(expected, "distinct seeded counts");

  const persisted = await db.select({ id: schema.userResourceAnnotations.id, userId: schema.userResourceAnnotations.userId,
    resourceId: schema.userResourceAnnotations.resourceId, content: schema.userResourceAnnotations.content,
    updatedAt: schema.userResourceAnnotations.updatedAt }).from(schema.userResourceAnnotations)
    .where(inArray(schema.userResourceAnnotations.userId, accounts.map((account) => account.id)));
  assert.equal(persisted.length, 3_240);
  assert.ok(persisted.every((row) => row.updatedAt.getTime() === annotationTimestamp.getTime()));
  const rowsByOwner = new Map<number, typeof persisted>();
  for (const row of persisted) {
    const owned = rowsByOwner.get(row.userId) ?? [];
    owned.push(row);
    rowsByOwner.set(row.userId, owned);
  }
  for (const owned of rowsByOwner.values()) owned.sort((left, right) => right.id - left.id);
  assert.equal(rowsByOwner.size, 80);

  const firstPages = await concurrentCalls((caller) => caller.annotations.listAllMine({ page: 1, pageSize: 5 }), "annotation page 1");
  const secondPages = await concurrentCalls((caller) => caller.annotations.listAllMine({ page: 2, pageSize: 5 }), "annotation page 2");
  for (let index = 0; index < accounts.length; index++) {
    const owned = rowsByOwner.get(accounts[index]!.id)!;
    assert.equal(owned.length, index + 1);
    for (const [pageIndex, result] of [firstPages[index]!, secondPages[index]!].entries()) {
      const expectedPage = owned.slice(pageIndex * 5, (pageIndex + 1) * 5);
      assert.equal(result.page, pageIndex + 1);
      assert.equal(result.pageSize, 5);
      assert.equal(result.total, index + 1);
      assert.equal(result.items.length, expectedPage.length);
      assert.equal(new Set(result.items.map((item) => item.id)).size, result.items.length);
      for (const [itemIndex, item] of result.items.entries()) {
        const saved = expectedPage[itemIndex]!;
        assert.ok(item.id === saved.id && item.content === saved.content && item.resourceId === saved.resourceId,
          "Each page must contain only its owner's persisted rows in descending ID order when timestamps tie");
        assert.ok(item.updatedAt.getTime() === annotationTimestamp.getTime());
        assert.ok(item.subject === subject && item.resourceTitle.includes(marker));
      }
    }
    const firstIds = new Set(firstPages[index]!.items.map((item) => item.id));
    assert.ok(secondPages[index]!.items.every((item) => !firstIds.has(item.id)), "Tied timestamps must not repeat rows across pages");
    assert.equal(firstPages[index]!.items.length + secondPages[index]!.items.length, Math.min(10, index + 1));
  }
  assert.deepEqual(await fixture.verifyAnnotations(persisted), { expected: 3_240, actual: 3_240, matched: true });

  const changedAccount = accounts[79]!;
  await db.delete(schema.userResourceAnnotations).where(eq(schema.userResourceAnnotations.userId, changedAccount.id));
  expected[79] = { ...expected[79]!, annotations: 0 };
  await refresh(expected, "one account cleared, 79 accounts unchanged");
  assert.deepEqual(await fixture.verifyAnnotations(annotations.filter((row) => row.userId !== changedAccount.id)), {
    expected: 3_160, actual: 3_160, matched: true
  });
});
