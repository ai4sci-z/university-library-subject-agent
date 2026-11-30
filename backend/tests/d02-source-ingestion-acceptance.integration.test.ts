import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("D-02 fixture acceptance joins API and CSV ingestion through search, export and audit", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "D-02 acceptance may only write to the isolated test database");
  const [
    { appRouter },
    { db, pool },
    schema,
    orm,
    { importCrossrefResources },
    { normalizeCrossrefWork },
    { DEFAULT_QUALITY_RULES },
    { parseCsv }
  ] = await Promise.all([
    import("../src/api/root.js"),
    import("../src/db/client.js"),
    import("../src/db/schema.js"),
    import("drizzle-orm"),
    import("../scripts/crossref-resource-import.js"),
    import("../src/lib/scholarly-source.js"),
    import("../src/lib/metadata-import-quality.js"),
    import("../src/lib/csv-parser.js")
  ]);

  const token = randomUUID().slice(0, 8);
  const marker = `D02-FIXTURE-${token}`;
  const requestId = `d02-${randomUUID()}`;
  const doi = `10.1234/d02-${randomUUID()}`;
  const resourceTitle = `${marker} API 论文`;
  const journalName = `${marker} CSV 期刊`;
  const sourceName = `${marker} 内部合成来源`;
  let actorId = 0;
  let resourceId = 0;
  let journalId = 0;
  let resourceSnapshotHash = "";
  let fetchedResourceTitle = resourceTitle;

  t.after(async () => {
    try {
      await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, requestId));
      if (actorId) {
        const batches = await db.select({ id: schema.metadataImportBatches.id })
          .from(schema.metadataImportBatches)
          .where(orm.eq(schema.metadataImportBatches.createdBy, actorId))
          .orderBy(orm.desc(schema.metadataImportBatches.id));
        for (const batch of batches) {
          await db.delete(schema.metadataImportBatches).where(orm.eq(schema.metadataImportBatches.id, batch.id));
        }
      }
      await db.delete(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, journalName));
      await db.delete(schema.resources).where(orm.and(
        orm.eq(schema.resources.externalProvider, "Crossref"),
        orm.eq(schema.resources.externalRecordId, doi)
      ));
      if (actorId) await db.delete(schema.users).where(orm.eq(schema.users.id, actorId));
    } finally {
      await pool.end();
    }
  });

  const [actor] = await db.insert(schema.users).values({
    name: `${marker} 管理员`,
    email: `d02-${token}@example.test`,
    role: "admin"
  });
  actorId = Number(actor.insertId);
  const caller = appRouter.createCaller({
    user: { id: actorId, name: `${marker} 管理员`, role: "admin" },
    authMethod: "local",
    requestId
  });
  const fetchCrossrefFixture = async (requestedDoi: string) => normalizeCrossrefWork({
    DOI: requestedDoi,
    title: [fetchedResourceTitle],
    author: [{ given: "D02", family: "Fixture" }],
    publisher: `${marker} API 出版机构`,
    published: { "date-parts": [[2026, 9, 15]] },
    subject: ["metadata acceptance"]
  });

  await t.test("API dry-run validates without writes, then formal import persists traceable metadata", async () => {
    const dryRun = await importCrossrefResources([doi], "工学", {
      dryRun: true,
      fetch: fetchCrossrefFixture,
      audit: { requestId }
    });
    assert.deepEqual([dryRun.ok, dryRun.created, dryRun.updated, dryRun.skipped], [true, 1, 0, 0]);
    assert.equal((await db.select().from(schema.resources).where(orm.eq(schema.resources.externalRecordId, doi))).length, 0);
    assert.equal((await db.select().from(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, requestId))).length, 0);

    const imported = await importCrossrefResources([doi], "工学", {
      fetch: fetchCrossrefFixture,
      audit: { requestId }
    });
    assert.deepEqual([imported.ok, imported.created, imported.updated, imported.skipped], [true, 1, 0, 0]);
    const [resource] = await db.select().from(schema.resources).where(orm.and(
      orm.eq(schema.resources.externalProvider, "Crossref"),
      orm.eq(schema.resources.externalRecordId, doi)
    ));
    assert.ok(resource);
    resourceId = resource.id;
    assert.equal(resource.title, resourceTitle);
    assert.equal(resource.status, "published");
    assert.equal(resource.subject, "工学");
    assert.match(resource.externalSnapshotHash ?? "", /^[a-f0-9]{64}$/);
    resourceSnapshotHash = resource.externalSnapshotHash ?? "";
    assert.ok(resource.externalRetrievedAt instanceof Date);
    assert.equal((resource.metadata as { provider?: string }).provider, "Crossref");
  });

  let invalidBatchId = 0;
  let correctedBatchId = 0;
  const requiredFields = ["name", "subject", "publisher", "metadataSourceName", "metadataSourceUrl"] as const;

  await t.test("CSV quality batch records three rule classes, correction lineage and atomic import", async () => {
    const invalidRules = {
      ...DEFAULT_QUALITY_RULES,
      requiredFields: [...requiredFields],
      maxNameLength: 10,
      allowedSubjects: ["理学"]
    };
    const invalidCsv = [
      "name,subject,issn,publisher,official_url,metadata_source_name,metadata_source_url",
      `${journalName},工学,bad,,https://journal.example.test,${sourceName},https://source.example.test`
    ].join("\n") + "\n\n";
    const invalid = await caller.metadataImports.create({ sourceName, csv: invalidCsv, rules: invalidRules });
    invalidBatchId = invalid.id;
    assert.equal(invalid.status, "invalid");
    assert.deepEqual(invalid.plan.summary, { inputRows: 1, validRows: 0, invalidRows: 1, duplicateRows: 0 });
    assert.equal(invalid.plan.trace?.blankRecordsSkipped, 1, "physical blank records must be accounted for separately");
    assert.equal(invalid.plan.trace?.rows.length, 1, "a row with empty fields must remain a business row");
    assert.equal(invalid.plan.trace?.rows[0]?.values.publisher?.value, "", "empty publisher cell must be preserved in the trace");
    assert.ok(invalid.plan.errors[0]?.fields.includes("publisher"), "required-field rule must be evidenced");
    assert.ok(invalid.plan.errors[0]?.fields.includes("issn"), "format rule must be evidenced");
    assert.ok(invalid.plan.errors[0]?.fields.includes("name"), "length rule must be evidenced");
    assert.ok(invalid.plan.errors[0]?.fields.includes("subject"), "allowed-value rule must be evidenced");
    await assert.rejects(caller.metadataImports.commit({ id: invalid.id }), { code: "CONFLICT" });
    assert.equal((await db.select({ id: schema.subjectDatabases.id }).from(schema.subjectDatabases)
      .where(orm.eq(schema.subjectDatabases.name, journalName))).length, 0,
    "an invalid batch must not partially create a catalog row");

    const duplicateCsv = [
      "name,subject,issn,publisher,official_url,metadata_source_name,metadata_source_url",
      `${journalName}-重复,工学,0378-5955,${marker} CSV 出版机构,https://journal.example.test,${sourceName},https://source.example.test`,
      `${journalName}-重复,工学,0378-5955,${marker} CSV 出版机构,https://journal.example.test,${sourceName},https://source.example.test`,
      `${journalName}-唯一,工学,0378-5955,${marker} CSV 出版机构,https://journal.example.test,${sourceName},https://source.example.test`
    ].join("\n");
    const duplicateBatch = await caller.metadataImports.create({ sourceName, csv: duplicateCsv, rules: {
      ...invalidRules,
      maxNameLength: 160,
      allowedSubjects: ["工学"]
    } });
    assert.equal(duplicateBatch.status, "invalid");
    assert.deepEqual(duplicateBatch.plan.summary, { inputRows: 3, validRows: 1, invalidRows: 2, duplicateRows: 2 });
    assert.equal(duplicateBatch.plan.errors.filter((error) => error.message.includes("重复")).length, 2);
    await assert.rejects(caller.metadataImports.commit({ id: duplicateBatch.id }), { code: "CONFLICT" });
    const duplicateCatalogRows = await db.select({ name: schema.subjectDatabases.name }).from(schema.subjectDatabases)
      .where(orm.or(
        orm.eq(schema.subjectDatabases.name, `${journalName}-重复`),
        orm.eq(schema.subjectDatabases.name, `${journalName}-唯一`)
      ));
    assert.deepEqual(duplicateCatalogRows, [], "a duplicate batch must not partially import its valid-looking row");

    const correctedRules = { ...invalidRules, maxNameLength: 160, allowedSubjects: ["工学"] };
    const correctedCsv = [
      "name,subject,issn,publisher,official_url,metadata_source_name,metadata_source_url",
      `${journalName},工学,0378-5955,${marker} CSV 出版机构,https://journal.example.test,${sourceName},https://source.example.test`
    ].join("\n");
    const corrected = await caller.metadataImports.create({
      sourceName,
      csv: correctedCsv,
      rules: correctedRules,
      parentBatchId: invalid.id
    });
    correctedBatchId = corrected.id;
    assert.equal(corrected.status, "validated");
    assert.equal(corrected.parentBatchId, invalid.id);
    assert.equal(corrected.plan.correction?.rows[0]?.status, "matched");
    assert.ok(corrected.plan.correction?.rows[0]?.changes.some((change) => change.field === "issn"));
    assert.ok(corrected.plan.correction?.rows[0]?.changes.some((change) => change.field === "publisher"));

    const committed = await caller.metadataImports.commit({ id: corrected.id });
    assert.equal(committed.status, "applied");
    assert.deepEqual(committed.result, { created: 1, updated: 0, appliedRows: 1 });
    const [journal] = await db.select().from(schema.subjectDatabases).where(orm.and(
      orm.eq(schema.subjectDatabases.name, journalName),
      orm.eq(schema.subjectDatabases.subject, "工学")
    ));
    assert.ok(journal);
    journalId = journal.id;
    assert.equal(journal.databaseType, "journal");
    assert.equal(journal.metadataSourceName, sourceName);
    assert.equal(journal.status, "published");

    const invalidExport = JSON.parse((await caller.metadataImports.export({ id: invalid.id, format: "json" })).content);
    const correctedExport = parseCsv((await caller.metadataImports.export({ id: corrected.id, format: "csv" })).content);
    assert.equal(invalidExport.plan.summary.invalidRows, 1);
    assert.equal(correctedExport.length, 1);
    assert.equal(correctedExport[0]?.batch_id, String(corrected.id));
    assert.equal(correctedExport[0]?.parent_batch_id, String(invalid.id));
  });

  await t.test("changed API snapshots update in place and keep stable business identities", async () => {
    fetchedResourceTitle = `${resourceTitle} 修订版`;
    const apiReplay = await importCrossrefResources([`https://doi.org/${doi}`], "工学", {
      fetch: fetchCrossrefFixture,
      audit: { requestId }
    });
    assert.deepEqual([apiReplay.created, apiReplay.updated, apiReplay.skipped], [0, 1, 0]);
    const resourceRows = await db.select({ id: schema.resources.id }).from(schema.resources)
      .where(orm.eq(schema.resources.externalRecordId, doi));
    assert.deepEqual(resourceRows.map((row) => row.id), [resourceId]);
    const [updatedResource] = await db.select({ id: schema.resources.id, title: schema.resources.title, hash: schema.resources.externalSnapshotHash })
      .from(schema.resources).where(orm.eq(schema.resources.externalRecordId, doi));
    assert.equal(updatedResource?.id, resourceId);
    assert.equal(updatedResource?.title, `${resourceTitle} 修订版`);
    assert.match(updatedResource?.hash ?? "", /^[a-f0-9]{64}$/);
    assert.notEqual(updatedResource?.hash, resourceSnapshotHash);

    const replayCsv = [
      "name,subject,issn,publisher,official_url,metadata_source_name,metadata_source_url",
      `${journalName},工学,0378-5955,${marker} CSV 出版机构,https://journal.example.test,${sourceName},https://source.example.test`
    ].join("\n");
    const replay = await caller.metadataImports.create({
      sourceName,
      csv: replayCsv,
      rules: { ...DEFAULT_QUALITY_RULES, requiredFields: [...requiredFields], allowedSubjects: ["工学"] }
    });
    const appliedReplay = await caller.metadataImports.commit({ id: replay.id });
    assert.deepEqual(appliedReplay.result, { created: 0, updated: 1, appliedRows: 1 });
    const journalRows = await db.select({ id: schema.subjectDatabases.id }).from(schema.subjectDatabases)
      .where(orm.and(orm.eq(schema.subjectDatabases.name, journalName), orm.eq(schema.subjectDatabases.subject, "工学")));
    assert.deepEqual(journalRows.map((row) => row.id), [journalId]);
  });

  await t.test("both source classes stay aligned across paged search and CSV/JSON export", async () => {
    const firstPage = await caller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 1 });
    const secondPage = await caller.resources.unifiedSearch({ keyword: marker, page: 2, pageSize: 1 });
    assert.equal(firstPage.total, 2);
    assert.deepEqual(firstPage.sources, { resources: 1, catalogs: 1, experts: 0 });
    assert.equal(secondPage.total, 2);
    const searchKeys = new Set([...firstPage.items, ...secondPage.items].map((item) => `${item.sourceKind}:${item.id}`));
    assert.deepEqual(searchKeys, new Set([`resource:${resourceId}`, `catalog:${journalId}`]));
    assert.ok([...firstPage.items, ...secondPage.items].every((item) => item.sourceName));

    const filters = { keyword: marker, page: 1, pageSize: 20, scope: "all" as const };
    const csv = parseCsv(await caller.resources.export({ ...filters, format: "csv" }));
    const json = JSON.parse(await caller.resources.export({ ...filters, format: "json" })) as {
      schemaVersion: string;
      rowCount: number;
      items: Array<{ sourceKind: string; id: number; sourceName: string | null; detailPath: string }>;
    };
    const csvKeys = new Set(csv.map((row) => `${row.sourceKind}:${row.id}`));
    const jsonKeys = new Set(json.items.map((row) => `${row.sourceKind}:${row.id}`));
    assert.equal(json.schemaVersion, "resource-search-export-v1");
    assert.equal(json.rowCount, 2);
    assert.deepEqual(csvKeys, searchKeys);
    assert.deepEqual(jsonKeys, searchKeys);
    assert.ok(csv.every((row) => row["来源机构"] && row["详情入口"] && row["导出时间"]));
    assert.ok(json.items.every((row) => row.sourceName && row.detailPath));
  });

  await t.test("one request identifier reconciles import, correction, search and export audit events", async () => {
    const audits = await db.select().from(schema.auditLogs)
      .where(orm.eq(schema.auditLogs.requestId, requestId))
      .orderBy(orm.asc(schema.auditLogs.id));
    const actions = audits.map((row) => row.action);
    for (const action of [
      "resource.import.crossref",
      "metadata_import.create",
      "metadata_import.apply",
      "metadata_import.export",
      "resource.search.unified",
      "resource.export"
    ]) assert.ok(actions.includes(action), `missing D-02 audit action: ${action}`);
    assert.equal(actions.filter((action) => action === "resource.import.crossref").length, 2);
    assert.ok(audits.some((row) => row.action === "metadata_import.apply" && row.targetId === String(invalidBatchId)
      && row.outcome === "failure" && row.reason === "batch_conflict"));
    assert.ok(audits.some((row) => row.action === "metadata_import.apply" && row.targetId === String(correctedBatchId)
      && row.outcome === "success"));
    assert.ok(audits.some((row) => row.action === "resource.export" && row.outcome === "success"
      && (row.afterValue as { rowCount?: number } | null)?.rowCount === 2));
    const serialized = JSON.stringify(audits);
    assert.doesNotMatch(serialized, new RegExp(doi.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(serialized, /metadata acceptance|source\.example\.test/);
  });
});
