import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("OpenAlex资源导入真实MySQL幂等、状态保护、检索路径和无写入分支", { skip: !enabled }, async (t) => {
  const [{ buildOpenAcademicSnapshot, OPEN_ACADEMIC_SUBJECTS }, { runOpenAcademicResourceImport, importOpenAcademicSnapshotFile }, { db, pool }, schema, orm, { appRouter }] = await Promise.all([
    import("../src/lib/open-academic.ts"),
    import("../scripts/open-academic-import.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/api/root.ts")
  ]);
  const marker = `oai-${randomUUID()}`;
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/openalex-works-page.json", import.meta.url)), "utf8")) as {
    meta: { count: number; next_cursor: string };
    results: Record<string, unknown>[];
  };
  const tempRoot = mkdtempSync(resolve(tmpdir(), "sw-open-academic-import-"));
  const initialIds = [
    `https://openalex.org/W${Date.now()}101`,
    `https://openalex.org/W${Date.now()}102`
  ];
  const dryRunIds = [
    `https://openalex.org/W${Date.now()}201`,
    `https://openalex.org/W${Date.now()}202`
  ];
  const isolatedExternalIds = [...initialIds, ...dryRunIds];
  const initialPayload = {
    ...fixture,
    results: fixture.results.map((record, index) => ({
      ...record,
      id: initialIds[index],
      title: `${marker} initial ${index + 1}`,
      display_name: `${marker} initial ${index + 1}`,
      ids: { ...(record.ids as Record<string, unknown> | undefined), openalex: initialIds[index] }
    }))
  };

  function snapshotFile(name: string, payload = fixture) {
    const snapshot = buildOpenAcademicSnapshot({
      config: OPEN_ACADEMIC_SUBJECTS[0]!,
      cursor: "*",
      perPage: 100,
      requestUrl: "https://api.openalex.org/works?api_key=REDACTED",
      authentication: "api_key",
      payload,
      fetchedAt: "2026-09-15T10:00:00.000Z"
    });
    const file = resolve(tempRoot, name);
    writeFileSync(file, JSON.stringify(snapshot));
    return { file, snapshot };
  }

  const initial = snapshotFile("initial.json", initialPayload);
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });

  t.after(async () => {
    try {
      await db.delete(schema.resources).where(orm.inArray(schema.resources.externalRecordId, isolatedExternalIds));
      await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    } finally {
      await pool.end();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  const first = await runOpenAcademicResourceImport([initial.file], { audit: { requestId: `${marker}-openalex` } });
  assert.equal(first.created, 2);
  assert.equal(first.updated, 0);
  assert.equal(first.skipped, 0);
  assert.equal(first.issues.length, 0);

  const sourceIds = initial.snapshot.records.map((record) => record.providerRecordId);
  const rows = await db.select({
    id: schema.resources.id,
    status: schema.resources.status,
    externalProvider: schema.resources.externalProvider,
    externalRecordId: schema.resources.externalRecordId,
    externalSnapshotHash: schema.resources.externalSnapshotHash,
    metadata: schema.resources.metadata
  }).from(schema.resources).where(orm.inArray(schema.resources.externalRecordId, sourceIds));
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map((row) => row.externalProvider)), new Set(["OpenAlex"]));
  assert.deepEqual(new Set(rows.map((row) => row.externalRecordId)), new Set(sourceIds));
  assert.deepEqual(new Set(rows.map((row) => row.externalSnapshotHash)), new Set([initial.snapshot.contentSha256]));
  assert.ok(rows.every((row) => (row.metadata as Record<string, unknown>)?.snapshotHash === initial.snapshot.contentSha256));

  const search = await publicCaller.resources.unifiedSearch({ keyword: marker, type: "paper", page: 1, pageSize: 20 });
  const searched = search.items.find((item) => item.title === `${marker} initial 2`);
  assert.ok(searched);
  assert.equal(searched.detailPath, `/resources/db-resource-${rows.find((row) => row.externalRecordId === initialIds[1])?.id}`);

  const duplicate = await runOpenAcademicResourceImport([initial.file], { audit: { requestId: `${marker}-openalex` } });
  assert.equal(duplicate.created, 0);
  assert.equal(duplicate.updated, 2);
  assert.equal((await db.select({ id: schema.resources.id }).from(schema.resources).where(orm.inArray(schema.resources.externalRecordId, sourceIds))).length, 2);

  const byExternalId = async (externalId: string) => {
    const [row] = await db.select({ id: schema.resources.id, status: schema.resources.status }).from(schema.resources)
      .where(orm.eq(schema.resources.externalRecordId, externalId)).limit(1);
    assert.ok(row);
    return row;
  };
  const firstId = (await byExternalId(initialIds[0]!)).id;
  const secondId = (await byExternalId(initialIds[1]!)).id;
  await db.update(schema.resources).set({ status: "archived" }).where(orm.eq(schema.resources.id, firstId));
  await db.update(schema.resources).set({ status: "rejected" }).where(orm.eq(schema.resources.id, secondId));
  await runOpenAcademicResourceImport([initial.file], { audit: { requestId: `${marker}-openalex` } });
  assert.equal((await byExternalId(initialIds[0]!)).status, "archived");
  assert.equal((await byExternalId(initialIds[1]!)).status, "rejected");
  await db.update(schema.resources).set({ status: "draft" }).where(orm.eq(schema.resources.id, firstId));
  await runOpenAcademicResourceImport([initial.file], { audit: { requestId: `${marker}-openalex` } });
  assert.equal((await byExternalId(initialIds[0]!)).status, "draft");

  const dryPayload = {
    ...fixture,
    results: fixture.results.map((record, index) => ({
      ...record,
      id: dryRunIds[index],
      title: `${marker} dry-run ${index + 1}`,
      display_name: `${marker} dry-run ${index + 1}`,
      ids: { ...(record.ids as Record<string, unknown> | undefined), openalex: dryRunIds[index] }
    }))
  };
  const dryRun = snapshotFile("dry-run.json", dryPayload);
  const dryResult = await runOpenAcademicResourceImport([dryRun.file], { dryRun: true, audit: { requestId: `${marker}-openalex-dry` } });
  assert.equal(dryResult.created, 2);
  assert.equal(dryResult.updated, 0);
  assert.equal((await db.select({ id: schema.resources.id }).from(schema.resources).where(orm.inArray(schema.resources.externalRecordId, dryRunIds))).length, 0);
  const audits = await db.select({ actorId: schema.auditLogs.actorId, actorRole: schema.auditLogs.actorRole, action: schema.auditLogs.action, targetType: schema.auditLogs.targetType, afterValue: schema.auditLogs.afterValue })
    .from(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}-openalex%`));
  assert.equal(audits.length, 4, "正式导入每批一条，dry-run 不增加审计");
  assert.ok(audits.some((row) => row.action === "resource.import.openalex" && row.targetType === "resource_import" && row.actorRole === "system" && row.actorId === null));
  assert.doesNotMatch(JSON.stringify(audits), /api_key|secret|provider response|api\.openalex\.org\/works/);

  const invalidFile = resolve(tempRoot, "invalid.json");
  const invalidSnapshot = { ...initial.snapshot, contentSha256: "0".repeat(64), snapshotId: `sha256:${"0".repeat(64)}` };
  writeFileSync(invalidFile, JSON.stringify(invalidSnapshot));
  const invalidResult = await importOpenAcademicSnapshotFile(invalidFile, { audit: { requestId: `${marker}-invalid` } });
  assert.equal(invalidResult.created, 0);
  assert.equal(invalidResult.updated, 0);
  assert.equal(invalidResult.skipped, 1);
  assert.equal(invalidResult.issues[0]?.code, "invalid_snapshot");
  assert.equal((await db.select({ id: schema.resources.id }).from(schema.resources).where(orm.inArray(schema.resources.externalRecordId, dryRunIds))).length, 0);

  const partial = await runOpenAcademicResourceImport([initial.file, invalidFile], { audit: { requestId: `${marker}-partial` } });
  assert.equal(partial.ok, false);
  assert.equal(partial.updated, 2);
  await assert.rejects(runOpenAcademicResourceImport([resolve(tempRoot, "missing.json")], { audit: { requestId: `${marker}-throw` } }), /OpenAlex resource import failed/);
  const admin = appRouter.createCaller({ user: { id: 900001, name: "Import audit reviewer", role: "admin" }, authMethod: "local" });
  const page = await admin.audit.list({ action: "resource.import.openalex", targetType: "resource_import", outcome: "failure", page: 1, pageSize: 100 });
  const failures = page.items.filter((row) => row.requestId?.startsWith(marker));
  assert.equal(failures.length, 3);
  const partialAudit = failures.find((row) => row.requestId === `${marker}-partial`)!;
  assert.equal((partialAudit.afterValue as { updated: number }).updated, 2);
  const thrownAudit = failures.find((row) => row.requestId === `${marker}-throw`)!;
  assert.equal((thrownAudit.afterValue as { exceptionCount: number }).exceptionCount, 1);
  assert.ok(failures.every((row) => row.actorId === null && row.actorRole === "system" && row.createdAt instanceof Date));
  assert.doesNotMatch(JSON.stringify(failures), /missing\.json|invalid\.json|initial\.json|api\.openalex\.org/);
});
