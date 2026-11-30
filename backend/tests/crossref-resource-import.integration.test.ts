import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("Crossref resource import writes and updates one MySQL row per provider plus DOI", { skip: !enabled }, async (t) => {
  const [{ importCrossrefResources }, { db, pool }, schema, orm, source] = await Promise.all([
    import("../scripts/crossref-resource-import.js"), import("../src/db/client.js"), import("../src/db/schema.js"), import("drizzle-orm"), import("../src/lib/scholarly-source.js")
  ]);
  const { appRouter } = await import("../src/api/root.js");
  const doi = `10.1234/crossref-${randomUUID()}`;
  const title = `Crossref integration ${randomUUID()}`;
  const fetch = async (requested: string) => source.normalizeCrossrefWork({ DOI: requested, title: [title], publisher: "Test Publisher" });
  const requestId = `crossref-audit-${randomUUID()}`;
  t.after(async () => { await db.delete(schema.resources).where(orm.and(orm.eq(schema.resources.externalProvider, "Crossref"), orm.eq(schema.resources.externalRecordId, doi))); await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, requestId)); await pool.end(); });
  const first = await importCrossrefResources([doi], "工学", { fetch, audit: { requestId } });
  assert.deepEqual([first.created, first.updated], [1, 0]);
  const [row] = await db.select({ id: schema.resources.id, hash: schema.resources.externalSnapshotHash, retrievedAt: schema.resources.externalRetrievedAt }).from(schema.resources).where(orm.and(orm.eq(schema.resources.externalProvider, "Crossref"), orm.eq(schema.resources.externalRecordId, doi)));
  assert.ok(row?.id); assert.match(row?.hash ?? "", /^[a-f0-9]{64}$/); assert.ok(row?.retrievedAt);
  const caller = appRouter.createCaller({ user: null, authMethod: null, requestId });
  const search = await caller.resources.unifiedSearch({ keyword: title, type: "paper", page: 1, pageSize: 20 });
  assert.ok(search.items.some((item) => item.title === title));
  assert.equal((await caller.resources.byId({ id: row!.id })).title, title);
  const audits = await db.select({ actorId: schema.auditLogs.actorId, actorRole: schema.auditLogs.actorRole, action: schema.auditLogs.action, targetType: schema.auditLogs.targetType, afterValue: schema.auditLogs.afterValue })
    .from(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, requestId));
  assert.ok(audits.some((item) => item.action === "resource.import.crossref" && item.targetType === "resource_import" && item.actorRole === "system" && item.actorId === null));
  assert.doesNotMatch(JSON.stringify(audits), /provider response|api_key|secret|rawError/);
  for (const status of ["archived", "draft", "rejected"] as const) {
    await db.update(schema.resources).set({ status }).where(orm.eq(schema.resources.id, row!.id));
    await importCrossrefResources([doi], "工学", { fetch, audit: { requestId } });
    const [preserved] = await db.select({ status: schema.resources.status }).from(schema.resources).where(orm.eq(schema.resources.id, row!.id));
    assert.equal(preserved?.status, status);
  }
  const second = await importCrossrefResources([`https://doi.org/${doi}`], "工学", { fetch, audit: { requestId } });
  assert.deepEqual([second.created, second.updated], [0, 1]);
  assert.equal((await db.select({ id: schema.resources.id }).from(schema.resources).where(orm.eq(schema.resources.externalRecordId, doi))).length, 1);
  const importAudits = () => db.select().from(schema.auditLogs).where(orm.and(
    orm.eq(schema.auditLogs.requestId, requestId), orm.eq(schema.auditLogs.action, "resource.import.crossref")
  ));
  assert.equal((await importAudits()).length, 5);
  await importCrossrefResources([doi], "工学", { dryRun: true, fetch, audit: { requestId } });
  assert.equal((await importAudits()).length, 5, "dry-run 不增加审计");
  const partial = await importCrossrefResources([doi, "not-a-doi"], "工学", { fetch, audit: { requestId } });
  assert.equal(partial.ok, false);
  assert.equal(partial.updated, 1);
  await assert.rejects(importCrossrefResources([], "工学", { audit: { requestId } }), /Crossref resource import failed/);
  const rows = await importAudits();
  assert.equal(rows.length, 7);
  const failures = rows.filter((row) => row.outcome === "failure");
  assert.equal(failures.length, 2);
  assert.ok(failures.some((row) => (row.afterValue as { updated: number }).updated === 1));
  assert.ok(failures.some((row) => (row.afterValue as { exceptionCount: number }).exceptionCount === 1));
  assert.ok(rows.every((row) => row.actorId === null && row.actorRole === "system" && row.createdAt instanceof Date));
  const serialized = JSON.stringify(rows);
  assert.equal(serialized.includes(doi), false);
  assert.equal(serialized.includes(title), false);
  assert.equal(serialized.includes("not-a-doi"), false);
});
