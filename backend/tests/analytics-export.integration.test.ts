import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseCsv } from "../src/lib/csv-parser.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const PRIVATE_TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test_q50_analytics_20260917";
function dedicatedDatabase(value = process.env.DATABASE_URL) {
  return value === TEST_DATABASE_URL || value === PRIVATE_TEST_DATABASE_URL;
}

test("Q50 analytics exports reconcile real isolated MySQL, windows, snapshot, ACL and audit", {
  skip: !dedicatedDatabase(), timeout: 120_000
}, async (t) => {
  assert.ok(dedicatedDatabase());
  const { analyticsRouter } = await import("../src/api/analytics.ts");
  const { db, pool } = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const { and, eq, inArray } = await import("drizzle-orm");
  const marker = `q50-${randomUUID()}`;
  const privateSentinel = "Q50_PRIVATE_SOURCE_CONTENT";
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const users: number[] = [];
  const resources: number[] = [];
  let projectId: number | undefined;
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Q50 forbids external HTTP/model calls"); });
  const window = { from: "2032-02-29", to: "2032-03-02" };
  const timestamps = ["2032-02-28T15:59:59Z", "2032-02-28T16:00:00Z", "2032-02-29T01:00:00Z",
    "2032-03-02T15:59:59Z", "2032-03-02T16:00:00Z"];
  const included = (index: number) => index >= 1 && index <= 3;
  t.after(async () => {
    try {
      await db.transaction(async (tx) => {
        if (users.length) {
          await tx.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, users));
          await tx.delete(schema.agentRuns).where(inArray(schema.agentRuns.userId, users));
          await tx.delete(schema.resourceFavorites).where(inArray(schema.resourceFavorites.userId, users));
          await tx.delete(schema.chatMessages).where(inArray(schema.chatMessages.userId, users));
          await tx.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, users));
        }
        if (projectId !== undefined) {
          for (const table of [schema.researchSummaryJobs, schema.researchIngestionJobs, schema.researchCorpusSources,
            schema.sourceSnapshots, schema.researchSourceObjects, schema.researchSources, schema.researchParserVersions,
            schema.researchCorpora]) await tx.delete(table).where(eq(table.projectId, projectId));
          await tx.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId));
        }
        if (resources.length) await tx.delete(schema.resources).where(inArray(schema.resources.id, resources));
        if (users.length) {
          await tx.delete(schema.localUsers).where(inArray(schema.localUsers.userId, users));
          await tx.delete(schema.users).where(inArray(schema.users.id, users));
        }
      });
      assert.deepEqual(await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.id, users)), []);
      assert.deepEqual(await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, users)), []);
      assert.equal(network.mock.callCount(), 0);
    } finally { await pool.end(); }
  });
  const [adminRow] = await db.insert(schema.users).values({ name: marker, email: `${marker}-admin@example.invalid`, role: "admin" });
  const adminId = Number(adminRow.insertId);
  users.push(adminId);
  const caller = analyticsRouter.createCaller({ user: { id: adminId, name: marker, role: "admin" },
    authMethod: "local", requestId: marker });
  const baseline = await caller.trends(window);
  assert.deepEqual(baseline.additions, { registeredUsers: 0, resources: 0 }, "The fixture calendar window must be empty");
  assert.equal(baseline.days.reduce((sum, day) => sum + day.visits + day.questions + day.favorites + day.tasks, 0), 0);

  const [project] = await db.insert(schema.researchProjects).values({ ownerId: adminId, title: marker });
  projectId = Number(project.insertId);
  const [corpus] = await db.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId, name: marker, createdBy: adminId });
  const corpusId = Number(corpus.insertId);
  const [parser] = await db.insert(schema.researchParserVersions).values({ publicId: randomUUID(), projectId,
    parserName: "q50", parserVersion: "v1", artifactDigest: hash(marker), configHash: hash("q50"),
    supportedFormats: ["text/plain"], createdBy: adminId });
  const parserVersionId = Number(parser.insertId);
  for (const [index, timestamp] of timestamps.entries()) {
    const createdAt = new Date(timestamp);
    const [user] = await db.insert(schema.users).values({ name: marker, email: `${marker}-${index}@example.invalid` });
    const userId = Number(user.insertId);
    users.push(userId);
    await db.insert(schema.localUsers).values({ userId, username: `${marker}-${index}`, displayName: marker,
      email: `${marker}-${index}@example.invalid`, passwordHash: "disabled-fixture", status: "disabled", createdAt });
    const [resource] = await db.insert(schema.resources).values({ title: privateSentinel, subject: "Q50", resourceType: "paper",
      status: (["draft", "pending", "archived", "published", "rejected"] as const)[index], createdAt });
    const resourceId = Number(resource.insertId);
    resources.push(resourceId);
    await db.insert(schema.browseRecords).values({ userId, module: "resource", itemId: String(resourceId), title: privateSentinel,
      subject: "Boundary", createdAt });
    await db.insert(schema.resourceFavorites).values({ userId, resourceId, createdAt });
    await db.insert(schema.chatMessages).values([
      { userId, sessionId: `${marker}-${index}`, role: "user", content: privateSentinel, createdAt },
      { userId, sessionId: `${marker}-${index}`, role: "assistant", content: privateSentinel, createdAt },
      { userId, sessionId: `expert-${marker}-${index}`, role: "user", content: privateSentinel, createdAt }
    ]);
    await db.insert(schema.agentRuns).values({ publicId: randomUUID(), userId, sessionId: marker, requestKey: randomUUID(),
      goal: privateSentinel, state: {}, status: "completed", createdAt });
    const contentHash = hash(`${marker}-${index}`);
    const [object] = await db.insert(schema.researchSourceObjects).values({ publicId: randomUUID(), projectId,
      sha256: contentHash, byteSize: 1, storageProvider: "local", storageBucket: "q50-synthetic",
      storageKey: `q50/${contentHash}`, originalFilename: "fixture.txt", mediaType: "text/plain", detectedFormat: "text", createdBy: adminId });
    const objectId = Number(object.insertId);
    const [source] = await db.insert(schema.researchSources).values({ projectId, canonicalType: "upload", canonicalKey: contentHash,
      title: privateSentinel, sourceType: "text", provider: "private_upload", createdBy: adminId });
    const sourceId = Number(source.insertId);
    const [snapshot] = await db.insert(schema.sourceSnapshots).values({ projectId, sourceId, objectId, contentHash,
      snapshotType: "fulltext", provider: "private_upload", rawPayload: { synthetic: true }, retrievedAt: createdAt, parserVersion: "q50" });
    const snapshotId = Number(snapshot.insertId);
    const [corpusSource] = await db.insert(schema.researchCorpusSources).values({ publicId: randomUUID(), projectId, corpusId,
      sourceId, snapshotId, objectId, status: "ready", createdBy: adminId });
    const corpusSourceId = Number(corpusSource.insertId);
    const [ingestion] = await db.insert(schema.researchIngestionJobs).values({ publicId: randomUUID(), projectId, corpusId,
      corpusSourceId, snapshotId, parserVersionId, requestKey: randomUUID(), inputHash: contentHash,
      status: "completed", phase: "finalize", createdBy: adminId, createdAt });
    await db.insert(schema.researchSummaryJobs).values({ publicId: randomUUID(), projectId, corpusId, corpusSourceId,
      snapshotId, parserVersionId, ingestionJobId: Number(ingestion.insertId), requestKey: randomUUID(), inputHash: contentHash,
      modelAlias: "offline-fixture", modelMode: "fast", promptVersion: "v1", schemaContractVersion: "v1", skillVersion: "v1",
      status: "failed", errorMessage: privateSentinel, createdBy: adminId, createdAt });
  }
  const ranking = Array.from({ length: 12 }, (_, index) => ({ subject: index === 0 ? "=1+1" : `Q50 Subject ${index}`, value: 20 - index }));
  await db.insert(schema.browseRecords).values(ranking.flatMap((item) => Array.from({ length: item.value }, (_, index) => ({
    userId: adminId, module: "resource", itemId: `${item.subject}-${index}`, title: privateSentinel,
    subject: item.subject, createdAt: new Date(timestamps[1]!)
  }))));
  await db.insert(schema.browseRecords).values({ userId: adminId, module: "resource", itemId: "null-subject", title: privateSentinel,
    subject: null, createdAt: new Date(timestamps[3]!) });
  const expectedDays = [
    { day: "02-29", visits: 2 + ranking.reduce((sum, item) => sum + item.value, 0), questions: 2, favorites: 2, tasks: 6 },
    { day: "03-01", visits: 0, questions: 0, favorites: 0, tasks: 0 },
    { day: "03-02", visits: 2, questions: 1, favorites: 1, tasks: 3 }
  ];
  const audits = () => db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.actorId, adminId), eq(schema.auditLogs.action, "analytics.export")));

  for (const metric of ["usage", "tasks"] as const) await t.test(`${metric}: both formats include boundaries, zero day, all ledgers, Top10 and safe audit`, async () => {
    const trends = await caller.trends({ ...window, metric });
    assert.deepEqual(trends.window, { ...window, days: 3, timezone: "Asia/Shanghai" });
    assert.deepEqual(trends.additions, { registeredUsers: timestamps.filter((_, index) => included(index)).length, resources: 3 });
    assert.deepEqual(trends.days, expectedDays);
    assert.deepEqual(trends.bySubject, ranking.slice(0, 10));
    assert.equal(trends.taskVolume.total, 9);
    for (const format of ["json", "csv"] as const) {
      const before = (await audits()).length;
      const envelope = await caller.export({ ...window, metric, format });
      assert.equal(envelope.rowCount, 29);
      assert.equal(envelope.body.includes(privateSentinel), false);
      if (format === "json") {
        const payload = JSON.parse(envelope.body);
        assert.deepEqual(payload.trends, trends.days);
        assert.deepEqual(payload.subjectRanking, trends.bySubject);
        assert.deepEqual(payload.summary, { visits: 178, questions: 3, favorites: 3, tasks: 9,
          interactions: 184, registeredUsers: 3, addedResources: 3 });
        assert.equal(payload.metric, metric);
      } else {
        const rows = parseCsv(envelope.body, { strictColumns: true });
        assert.equal(rows.length, envelope.rowCount);
        assert.deepEqual(Object.fromEntries(rows.filter((row) => row.section === "summary").map((row) => [row.metric, Number(row.value)])),
          { visits: 178, questions: 3, favorites: 3, tasks: 9, interactions: 184, registeredUsers: 3, addedResources: 3 });
        assert.equal(rows.filter((row) => row.section === "trend").length, 12);
        assert.ok(rows.filter((row) => row.day === "03-01").every((row) => row.value === "0"));
        assert.deepEqual(rows.filter((row) => row.section === "subject_ranking").map((row) => ({ subject: row.subject, value: Number(row.value) })),
          ranking.slice(0, 10).map((row) => ({ ...row, subject: row.subject.startsWith("=") ? `'${row.subject}` : row.subject })));
        assert.ok(rows.every((row) => row.from === window.from && row.to === window.to && row.period_days === "3"
          && row.timezone === "Asia/Shanghai" && row.selected_metric === metric && row.exported_at === envelope.exportedAt));
      }
      const recorded = await audits();
      assert.equal(recorded.length, before + 1);
      const audit = recorded.at(-1)!;
      assert.equal(audit.targetType, "analytics_export");
      assert.equal(audit.outcome, "success");
      assert.equal(audit.requestId, marker);
      assert.deepEqual(audit.afterValue, { format, metric, ...window, days: 3, rowCount: 29 });
      assert.equal(JSON.stringify(audit).includes(privateSentinel), false);
    }
  });

  await t.test("empty, default, leap-year 366-day and invalid windows have explicit contracts", async () => {
    const empty = await caller.export({ from: "2033-02-01", to: "2033-02-01", format: "csv" });
    assert.equal(empty.rowCount, 11);
    assert.ok(parseCsv(empty.body).every((row) => row.value === "0"));
    const full = JSON.parse((await caller.export({ from: "2032-01-01", to: "2032-12-31", format: "json" })).body);
    assert.equal(full.dataScope.periodDays, 366);
    assert.equal(full.trends.length, 366);
    const current = JSON.parse((await caller.export({ format: "json" })).body);
    assert.equal(current.dataScope.periodDays, 30);
    assert.equal(current.metric, "usage");
    for (const dates of [{ from: "2031-02-29", to: "2031-03-01" }, { from: "2032-03-03", to: "2032-03-02" },
      { from: "2032-01-01", to: "2033-01-01" }]) {
      const before = (await audits()).length;
      await assert.rejects(caller.export({ ...dates, format: "csv" }), { code: "BAD_REQUEST" });
      const recorded = await audits();
      assert.equal(recorded.length, before + 1);
      assert.equal(recorded.at(-1)!.outcome, "failure");
      assert.equal(recorded.at(-1)!.reason, "BAD_REQUEST");
      assert.equal(recorded.at(-1)!.afterValue, null);
    }
  });

  await t.test("anonymous, ordinary users and experts cannot export either format", async () => {
    const before = (await audits()).length;
    for (const role of [null, "user", "expert"] as const) for (const format of ["json", "csv"] as const) {
      const denied = analyticsRouter.createCaller({ user: role ? { id: users[1]!, name: marker, role } : null,
        authMethod: role ? "local" : null });
      await assert.rejects(denied.export({ ...window, format }), { code: role ? "FORBIDDEN" : "UNAUTHORIZED" });
    }
    assert.equal((await audits()).length, before);
  });

  await t.test("repeatable-read export excludes a concurrent committed resource added after its first query", async (st) => {
    const originalTransaction = db.transaction.bind(db);
    let concurrentId: number | undefined;
    let intercepted = 0;
    st.mock.method(db, "transaction", ((callback: Parameters<typeof db.transaction>[0], options: Parameters<typeof db.transaction>[1]) =>
      originalTransaction(async (tx) => {
        const originalSelect = tx.select.bind(tx);
        let selects = 0;
        st.mock.method(tx, "select", ((...args: Parameters<typeof tx.select>) => {
          const query = originalSelect(...args);
          if (++selects !== 2) return query;
          return { from: (table: typeof schema.resources) => ({ where: async (...where: Parameters<ReturnType<typeof query.from>["where"]>) => {
            const [added] = await db.insert(schema.resources).values({ title: marker, subject: "Q50", resourceType: "paper",
              status: "draft", createdAt: new Date(timestamps[1]!) });
            concurrentId = Number(added.insertId);
            resources.push(concurrentId);
            intercepted += 1;
            return query.from(table).where(...where);
          } }) };
        }) as typeof tx.select);
        return callback(tx);
      }, options)) as typeof db.transaction);
    const snapshot = JSON.parse((await caller.export({ ...window, format: "json" })).body);
    assert.equal(intercepted, 1);
    assert.equal(snapshot.summary.addedResources, 3);
    assert.equal((await caller.trends(window)).additions.resources, 4);
    await db.delete(schema.resources).where(eq(schema.resources.id, concurrentId!));
  });
});
