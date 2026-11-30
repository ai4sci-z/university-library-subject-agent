import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { RowDataPacket } from "mysql2/promise";
import type { Context } from "../src/trpc.js";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("SW-07 administrator journal quality batches persist, commit atomically and export safely", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const [{ db, pool }, schema, orm, { appRouter }, { DEFAULT_QUALITY_RULES }, { parseCsv }] = await Promise.all([
    import("../src/db/client.js"), import("../src/db/schema.js"), import("drizzle-orm"), import("../src/api/root.js"),
    import("../src/lib/metadata-import-quality.js"), import("../src/lib/csv-parser.js")
  ]);
  const marker = `mi-${randomUUID()}`;
  const actorIds: number[] = [];
  t.after(async () => {
    try {
      if (actorIds.length) {
        const batches = await db.select({ id: schema.metadataImportBatches.id }).from(schema.metadataImportBatches)
          .where(orm.inArray(schema.metadataImportBatches.createdBy, actorIds)).orderBy(orm.desc(schema.metadataImportBatches.id));
        for (const batch of batches) await db.delete(schema.metadataImportBatches).where(orm.eq(schema.metadataImportBatches.id, batch.id));
        await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
        await db.delete(schema.subjectDatabases).where(orm.like(schema.subjectDatabases.name, `${marker}%`));
        await db.delete(schema.users).where(orm.inArray(schema.users.id, actorIds));
      }
    } finally { await pool.end(); }
  });
  for (const suffix of ["admin", "admin2"]) {
    const [actor] = await db.insert(schema.users).values({ name: `${marker}-${suffix}`, email: `${marker}-${suffix}@example.test`, role: "admin" });
    actorIds.push(Number(actor.insertId));
  }
  const context: Context = { user: { id: actorIds[0]!, name: "Batch administrator", role: "admin" }, authMethod: "local", requestId: marker };
  const api = appRouter.createCaller(context).metadataImports;
  const otherApi = appRouter.createCaller({ ...context, user: { ...context.user!, id: actorIds[1]! } }).metadataImports;
  const rules = structuredClone(DEFAULT_QUALITY_RULES);
  const create = (csv: string, extra: Partial<Parameters<typeof api.create>[0]> = {}) => api.create({ sourceName: `${marker}-source`, csv, rules, ...extra });
  const uncheckedCreate = (value: unknown) => api.create(value as Parameters<typeof api.create>[0]);
  const expectedError = (code: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  };
  const auditCount = async (id: number, action: string, outcome = "success") => {
    const [row] = await db.select({ value: orm.count() }).from(schema.auditLogs).where(orm.and(
      orm.eq(schema.auditLogs.targetType, "metadata_import_batch"), orm.eq(schema.auditLogs.targetId, String(id)),
      orm.eq(schema.auditLogs.action, action), orm.eq(schema.auditLogs.outcome, outcome)
    ));
    return row!.value;
  };
  const batchCount = async () => {
    const [row] = await db.select({ value: orm.count() }).from(schema.metadataImportBatches).where(orm.inArray(schema.metadataImportBatches.createdBy, actorIds));
    return row!.value;
  };

  await t.test("0053 migration has compatible FKs and applied-state checks", async () => {
    const [columns] = await pool.query<RowDataPacket[]>(
      "SELECT column_name, column_type FROM information_schema.columns WHERE table_schema=database() AND table_name='metadata_import_batches'"
    );
    assert.equal(columns.length, 11);
    assert.equal(columns.find((row) => row.COLUMN_NAME === "created_by")?.COLUMN_TYPE, "bigint unsigned");
    const [keys] = await pool.query<RowDataPacket[]>(
      "SELECT constraint_name FROM information_schema.referential_constraints WHERE constraint_schema=database() AND table_name='metadata_import_batches'"
    );
    assert.equal(keys.length, 2);
    const { buildMetadataImportPlan } = await import("../src/lib/metadata-import-quality.js");
    const values = { sourceName: marker, inputHash: "0".repeat(64), rules, plan: buildMetadataImportPlan(`name,subject\n${marker}-fk,工学`, rules), status: "validated" as const, createdBy: actorIds[0]! };
    await assert.rejects(db.insert(schema.metadataImportBatches).values({ ...values, parentBatchId: 2_147_483_647 }));
    await assert.rejects(db.insert(schema.metadataImportBatches).values({ ...values, createdBy: Number.MAX_SAFE_INTEGER }));
    await assert.rejects(db.insert(schema.metadataImportBatches).values({ ...values, status: "applied" }));
  });

  await t.test("every procedure rejects anonymous, user and expert without side effects", async () => {
    const before = await batchCount();
    for (const role of [null, "user", "expert"] as const) {
      const caller = appRouter.createCaller({ ...context, user: role ? { ...context.user!, role } : null }).metadataImports;
      const code = role ? "FORBIDDEN" : "UNAUTHORIZED";
      for (const request of [
        () => caller.contract(), () => caller.list({ page: 1, pageSize: 20 }), () => caller.get({ id: 1 }),
        () => caller.create({ sourceName: marker, csv: `name,subject\n${marker},工学`, rules }),
        () => caller.commit({ id: 1 }), () => caller.export({ id: 1, format: "json" })
      ]) await assert.rejects(request, expectedError(code));
    }
    assert.equal(await batchCount(), before);
    const contract = await api.contract();
    assert.deepEqual(contract.defaultRules, rules);
    assert.equal(contract.maxRows, 200);
    assert.equal(contract.maxCsvBytes, 512 * 1024);
    assert.equal(contract.fieldMapping.official_url, "url");
    assert.ok(contract.fields.some((field) => field.key === "name" && field.required));
  });

  await t.test("strict inputs enforce byte, row, page, ID and closed rule limits", async () => {
    const before = await batchCount();
    const input = { sourceName: marker, csv: `name,subject\n${marker},工学`, rules };
    for (const value of [
      { ...input, sourceName: " " }, { ...input, sourceName: "x".repeat(161) }, { ...input, sourceName: "bad\nname" },
      { ...input, status: "applied" }, { ...input, createdBy: actorIds[1] }, { ...input, csv: "" },
      { ...input, csv: "x".repeat(512 * 1024 + 1) }, { ...input, csv: "中".repeat(180_000) },
      { ...input, csv: `name,subject\n${Array.from({ length: 201 }, (_, i) => `${marker}-${i},工学`).join("\n")}` },
      { ...input, csv: "name,subject,unsupported\nJournal,工学,x" },
      { ...input, csv: "name,subject\nJournal,工学,extra" }, { ...input, csv: 'name,subject\n"unterminated,工学' },
      { ...input, rules: { ...rules, requireHttps: false } }, { ...input, rules: { ...rules, maxNameLength: 161 } },
      { ...input, rules: { ...rules, requiredFields: ["name"] } }, { ...input, rules: { ...rules, status: "published" } },
      { ...input, parentBatchId: "1" }, { ...input, parentBatchId: 0 }
    ]) await assert.rejects(() => uncheckedCreate(value), expectedError("BAD_REQUEST"));
    await assert.rejects(() => create("name,subject\nPRIVATE_ROW,工学,extra"), (error: unknown) => {
      expectedError("BAD_REQUEST")(error);
      assert.equal((error as Error).message, "CSV 数据列数必须与表头一致");
      assert.equal((error as Error).message.includes("PRIVATE_ROW"), false);
      return true;
    });
    for (const value of [{ page: 0, pageSize: 20 }, { page: 1, pageSize: 21 }, { page: 1, pageSize: 0 }, { page: 1.5, pageSize: 1 }]) {
      await assert.rejects(() => api.list(value), expectedError("BAD_REQUEST"));
    }
    for (const id of [-1, 0, 1.5, 2_147_483_648]) await assert.rejects(() => api.get({ id }), expectedError("BAD_REQUEST"));
    await assert.rejects(() => create(input.csv, { parentBatchId: 2_147_483_647 }), expectedError("NOT_FOUND"));
    for (const request of [() => api.get({ id: 2_147_483_647 }), () => api.commit({ id: 2_147_483_647 }), () => api.export({ id: 2_147_483_647, format: "json" })]) {
      await assert.rejects(request, expectedError("NOT_FOUND"));
    }
    assert.equal(await batchCount(), before);
    const maximum = await create(`name,subject\n${Array.from({ length: 200 }, (_, i) => `${marker}-max-${i},工学`).join("\n")}`);
    assert.equal(maximum.plan.records.length, 200);
    assert.equal(maximum.status, "validated");
  });

  await t.test("invalid rows, counters, hash and rule snapshots survive correction and safe exports", async () => {
    const credentialUrl = new URL("https://journal.example.test");
    credentialUrl.username = "fixture";
    credentialUrl.password = "private-secret";
    const csv = `name,subject,issn,official_url\n${marker}-good,工学,0378-5955,https://journal.example.test\n${marker}-bad,,bad,${credentialUrl.href}\n${marker}-dup,工学,,\n${marker}-dup,工学,,`;
    const invalid = await create(csv, { sourceName: "=FORMULA()" });
    assert.equal(invalid.status, "invalid");
    assert.deepEqual(invalid.plan.summary, { inputRows: 4, validRows: 1, invalidRows: 3, duplicateRows: 2 });
    assert.equal(invalid.plan.errors.length, 3);
    assert.equal(invalid.inputHash, createHash("sha256").update(csv).digest("hex"));
    assert.equal(invalid.result, null);
    assert.equal(invalid.appliedAt, null);
    assert.equal("createdBy" in invalid, false);
    assert.equal(JSON.stringify(invalid).includes("private-secret"), false);
    assert.equal("csv" in invalid, false);
    assert.deepEqual(await otherApi.get({ id: invalid.id }), invalid);
    await assert.rejects(() => api.commit({ id: invalid.id }), expectedError("CONFLICT"));
    assert.deepEqual(await api.get({ id: invalid.id }), invalid);
    assert.equal(await auditCount(invalid.id, "metadata_import.apply"), 0);
    assert.equal(await auditCount(invalid.id, "metadata_import.apply", "failure"), 1);

    const nextRules = { ...rules, maxNameLength: 100, allowedSubjects: ["工学"], requiredFields: ["name", "subject", "publisher"] as ("name" | "subject" | "publisher")[] };
    const corrected = await create(`name,subject,publisher\n${marker}-corrected,工学,Publisher`, { parentBatchId: invalid.id, rules: nextRules });
    assert.equal(corrected.parentBatchId, invalid.id);
    assert.equal(corrected.status, "validated");
    assert.deepEqual(corrected.rules, nextRules);
    nextRules.allowedSubjects.push("理学");
    assert.deepEqual((await api.get({ id: corrected.id })).rules.allowedSubjects, ["工学"]);
    assert.deepEqual((await api.get({ id: invalid.id })).rules, rules);
    const invalidJson = await api.export({ id: invalid.id, format: "json" });
    const { exportedAt: invalidExportTime, ...invalidSnapshot } = JSON.parse(invalidJson.content);
    assert.deepEqual(invalidSnapshot, JSON.parse(JSON.stringify(invalid)));
    assert.ok(Math.abs(Date.now() - Date.parse(invalidExportTime)) < 5_000);
    const csvExport = await api.export({ id: invalid.id, format: "csv" });
    const csvRows = parseCsv(csvExport.content);
    assert.equal(csvRows.length, 4);
    assert.equal(csvRows[0]!.source_name, "'=FORMULA()");
    assert.ok(Math.abs(Date.now() - Date.parse(csvRows[0]!.exported_at!)) < 5_000);
    assert.deepEqual(csvRows.map((row) => row.row_status), ["valid", "invalid", "invalid", "invalid"]);
    assert.equal(csvExport.content.includes("private-secret"), false);
    assert.equal(csvExport.filename, `journal-import-${invalid.id}.csv`);
    assert.match(csvExport.mimeType, /^text\/csv/);
    const committed = await api.commit({ id: corrected.id });
    assert.deepEqual(committed.result, { created: 1, updated: 0, appliedRows: 1 });
    const { exportedAt, ...appliedSnapshot } = JSON.parse((await api.export({ id: corrected.id, format: "json" })).content);
    assert.deepEqual(appliedSnapshot, JSON.parse(JSON.stringify(committed)));
    assert.ok(Date.parse(exportedAt) >= committed.appliedAt!.getTime());
    const [audit] = await db.select().from(schema.auditLogs).where(orm.and(
      orm.eq(schema.auditLogs.targetId, String(invalid.id)), orm.eq(schema.auditLogs.action, "metadata_import.create")
    ));
    assert.deepEqual(audit?.afterValue, invalid.plan.summary);
    assert.equal(JSON.stringify(audit).includes("FORMULA"), false);
    assert.equal(JSON.stringify(audit).includes("private-secret"), false);
  });

  await t.test("source snapshots and correction differences persist through reload and both exports", async () => {
    const header = "name,subject,issn,description\n";
    const a = `${marker}-trace-a`, b = `${marker}-trace-b`;
    const parent = await create(header + `${a},工学,bad,"first\nsecond"\n\n${b},理学,1234-5679,old`);
    assert.equal(parent.snapshotStatus, "available");
    assert.equal(parent.plan.trace?.blankRecordsSkipped, 1);
    assert.deepEqual(parent.plan.trace?.rows.map((row) => [row.line, row.startLine, row.endLine]), [[2, 2, 3], [4, 5, 5]]);
    assert.deepEqual(parent.plan.trace?.rows[0]?.values.issn, { value: "bad" });
    const child = await create(header + `${b},理学,1234-5679,old\n${a},工学,1234-5679,new`, { parentBatchId: parent.id });
    assert.deepEqual(child.plan.correction?.rows.map((row) => [row.line, row.parentLine, row.status]), [[2, 4, "matched"], [3, 2, "matched"]]);
    assert.ok(child.plan.correction?.rows[1]?.changes.some((entry) => entry.field === "issn" && entry.before?.value === "bad" && entry.after?.value === "1234-5679"));
    assert.deepEqual(await otherApi.get({ id: child.id }), child);
    assert.deepEqual(await api.get({ id: parent.id }), parent);
    const [stored] = await db.select().from(schema.metadataImportBatches).where(orm.eq(schema.metadataImportBatches.id, child.id));
    assert.deepEqual(stored?.plan, child.plan);
    const json = JSON.parse((await api.export({ id: child.id, format: "json" })).content);
    assert.deepEqual(json.plan, child.plan);
    const csv = parseCsv((await api.export({ id: child.id, format: "csv" })).content);
    assert.equal(csv[1]?.parent_record, "2");
    assert.deepEqual(JSON.parse(csv[1]!.field_changes!), child.plan.correction?.rows[1]?.changes);
    assert.equal(JSON.parse(csv[1]!.source_values!).name.value, a);
    const [audit] = await db.select().from(schema.auditLogs).where(orm.and(
      orm.eq(schema.auditLogs.targetId, String(child.id)), orm.eq(schema.auditLogs.action, "metadata_import.create")
    ));
    assert.deepEqual(audit?.afterValue, child.plan.summary);
    assert.equal(JSON.stringify(audit).includes("first"), false);
    for (const role of [null, "user", "expert"] as const) {
      const caller = appRouter.createCaller({ ...context, user: role ? { ...context.user!, role } : null }).metadataImports;
      await assert.rejects(() => caller.get({ id: parent.id }), expectedError(role ? "FORBIDDEN" : "UNAUTHORIZED"));
      await assert.rejects(() => caller.export({ id: child.id, format: "json" }), expectedError(role ? "FORBIDDEN" : "UNAUTHORIZED"));
    }
  });

  await t.test("empty data records remain invalid and legacy batches do not gain invented snapshots", async () => {
    const input = `name,subject\n${marker}-empty,工学\n\n,\n"",""`;
    const invalid = await create(input);
    assert.deepEqual(invalid.plan.summary, { inputRows: 3, validRows: 1, invalidRows: 2, duplicateRows: 0 });
    assert.deepEqual(invalid.plan.errors.map((row) => row.line), [4, 5]);
    await assert.rejects(() => api.commit({ id: invalid.id }), expectedError("CONFLICT"));
    const before = await batchCount();
    await assert.rejects(() => create(`name,subject\n${marker},工学\n,,`), expectedError("BAD_REQUEST"));
    assert.equal(await batchCount(), before);
    const parent = await create(`name,subject,issn\n${marker}-legacy,工学,bad`);
    const { trace: _trace, correction: _correction, ...legacyPlan } = parent.plan;
    await db.update(schema.metadataImportBatches).set({ plan: legacyPlan }).where(orm.eq(schema.metadataImportBatches.id, parent.id));
    const legacy = await api.get({ id: parent.id });
    assert.equal(legacy.snapshotStatus, "unavailable");
    assert.equal(legacy.plan.trace, undefined);
    const child = await create(`name,subject,issn\n${marker}-legacy,工学,1234-5679`, { parentBatchId: parent.id });
    assert.equal(child.plan.correction?.rows[0]?.status, "parent_snapshot_unavailable");
    assert.deepEqual(child.plan.correction?.rows[0]?.changes, []);
    const csv = parseCsv((await api.export({ id: parent.id, format: "csv" })).content);
    assert.equal(csv[0]?.snapshot_status, "unavailable");
    assert.equal(csv[0]?.source_values, "");
    assert.equal(csv[0]?.blank_records_skipped, "");
    assert.equal(JSON.parse((await api.export({ id: parent.id, format: "json" })).content).snapshotStatus, "unavailable");
    assert.deepEqual(await api.get({ id: parent.id }), legacy);
  });

  await t.test("commit preserves archived status, empty optional fields and catalog administration fields", async () => {
    const name = `${marker}-archived`;
    const [existing] = await db.insert(schema.subjectDatabases).values({
      name, subject: "工学", databaseType: "journal", status: "archived", accessType: "public", sortOrder: 99,
      publisher: "Old publisher", englishName: "Keep English", isCore: true, url: "https://keep.example.test", metadataSourceName: "Keep source"
    });
    const batch = await create(`name,subject,publisher,english_name,is_core,official_url,metadata_source_name\n${name},工学,New publisher,,,,\n${marker}-new,工学,Publisher,,false,,`);
    const applied = await api.commit({ id: batch.id });
    assert.equal(applied.status, "applied");
    assert.ok(applied.appliedAt);
    assert.deepEqual(applied.result, { created: 1, updated: 1, appliedRows: 2 });
    assert.deepEqual(applied.plan, batch.plan);
    const [preserved] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, Number(existing.insertId)));
    assert.equal(preserved!.status, "archived");
    assert.equal(preserved!.accessType, "public");
    assert.equal(preserved!.sortOrder, 99);
    assert.equal(preserved!.publisher, "New publisher");
    assert.equal(preserved!.englishName, "Keep English");
    assert.equal(preserved!.isCore, true);
    assert.equal(preserved!.url, "https://keep.example.test");
    assert.equal(preserved!.metadataSourceName, "Keep source");
    assert.deepEqual(await otherApi.commit({ id: batch.id }), applied);
    assert.equal(await auditCount(batch.id, "metadata_import.apply"), 1);
    const noOp = await create(`name,subject\n${name},工学`);
    assert.deepEqual((await api.commit({ id: noOp.id })).result, { created: 0, updated: 1, appliedRows: 1 });
  });

  await t.test("concurrent replay commits once and concurrent same-key batches create only one catalog row", async () => {
    const batch = await create(`name,subject\n${marker}-replay,工学`);
    const replays = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? otherApi : api).commit({ id: batch.id })));
    for (const replay of replays) assert.deepEqual(replay, replays[0]);
    assert.equal(await auditCount(batch.id, "metadata_import.apply"), 1);
    const name = `${marker}-shared`;
    const first = await create(`name,subject\n${name},工学`);
    const second = await otherApi.create({ sourceName: marker, csv: `name,subject\n${name.toUpperCase()},工学`, rules });
    const results = await Promise.all([api.commit({ id: first.id }), otherApi.commit({ id: second.id })]);
    assert.equal(results.reduce((sum, item) => sum + item.result!.created, 0), 1);
    assert.equal(results.reduce((sum, item) => sum + item.result!.updated, 0), 1);
    const catalog = await db.select().from(schema.subjectDatabases).where(orm.and(orm.eq(schema.subjectDatabases.name, name), orm.eq(schema.subjectDatabases.subject, "工学")));
    assert.equal(catalog.length, 1);
    assert.equal(await auditCount(first.id, "metadata_import.apply"), 1);
    assert.equal(await auditCount(second.id, "metadata_import.apply"), 1);
  });

  await t.test("nonjournal and ambiguous existing keys cause explicit conflicts with complete rollback", async () => {
    for (const conflict of ["nonjournal", "ambiguous"] as const) {
      const name = `${marker}-${conflict}`;
      await db.insert(schema.subjectDatabases).values({ name, subject: "工学", databaseType: conflict === "nonjournal" ? "database" : "journal" });
      if (conflict === "ambiguous") await db.insert(schema.subjectDatabases).values({ name, subject: "工学", databaseType: "journal" });
      const existingName = `${marker}-${conflict}-existing`;
      await db.insert(schema.subjectDatabases).values({ name: existingName, subject: "工学", databaseType: "journal", publisher: "Keep publisher" });
      const batch = await create(`name,subject,publisher\n${existingName},工学,Must roll back\n${marker}-${conflict}-new,工学,Must roll back\n${name},工学,Conflict`);
      await assert.rejects(() => api.commit({ id: batch.id }), (error: unknown) => {
        expectedError("CONFLICT")(error);
        assert.match((error as Error).message, /第 4 行/);
        return true;
      });
      assert.deepEqual(await api.get({ id: batch.id }), batch);
      const [existing] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, existingName));
      assert.equal(existing!.publisher, "Keep publisher");
      assert.equal((await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, `${marker}-${conflict}-new`))).length, 0);
      assert.equal(await auditCount(batch.id, "metadata_import.apply"), 0);
      const [failureAudit] = await db.select().from(schema.auditLogs).where(orm.and(
        orm.eq(schema.auditLogs.targetId, String(batch.id)), orm.eq(schema.auditLogs.action, "metadata_import.apply"), orm.eq(schema.auditLogs.outcome, "failure")
      ));
      assert.equal(failureAudit!.reason, "batch_conflict");
      assert.equal(failureAudit!.beforeValue, null);
      assert.equal(failureAudit!.afterValue, null);
      assert.equal(JSON.stringify(failureAudit).includes("Must roll back"), false);
    }
  });

  await t.test("audit write failures roll back creation and business writes, redact errors and release the mutex", async () => {
    // A context longer than the audit column forces a real INSERT failure after
    // catalog writes, without changing server privileges or installing triggers.
    const failureRequest = `${marker}-${"private-driver-detail".repeat(5)}`;
    const failingApi = appRouter.createCaller({ ...context, requestId: failureRequest }).metadataImports;
    const existingName = `${marker}-audit-existing`;
    await db.insert(schema.subjectDatabases).values({ name: existingName, subject: "工学", databaseType: "journal", publisher: "Original" });
    const batch = await create(`name,subject,publisher\n${existingName},工学,Changed\n${marker}-audit-new,工学,New`);
    const before = await batchCount();
    for (const request of [
      () => failingApi.create({ sourceName: marker, csv: `name,subject\n${marker}-audit-create,工学`, rules }),
      () => failingApi.commit({ id: batch.id }), () => failingApi.export({ id: batch.id, format: "json" })
    ]) await assert.rejects(request, (error: unknown) => {
      expectedError("INTERNAL_SERVER_ERROR")(error);
      assert.equal((error as Error).message.includes("private-driver-detail"), false);
      assert.equal((error as Error).cause, undefined);
      return true;
    });
    assert.equal(await batchCount(), before);
    assert.deepEqual(await api.get({ id: batch.id }), batch);
    const [existing] = await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, existingName));
    assert.equal(existing!.publisher, "Original");
    assert.equal((await db.select().from(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.name, `${marker}-audit-new`))).length, 0);
    assert.equal(await auditCount(batch.id, "metadata_import.apply"), 0);
    assert.equal(await auditCount(batch.id, "metadata_import.export"), 0);
    assert.deepEqual((await api.commit({ id: batch.id })).result, { created: 1, updated: 1, appliedRows: 2 });
  });

  await t.test("GET_LOCK timeout returns its connection and an uncertain acquisition destroys it", async (subtest) => {
    const lockSql = "CONCAT('journal-quality:', LEFT(SHA2(DATABASE(), 256), 40))";
    const batch = await create(`name,subject\n${marker}-timeout,工学`);
    const originalGetConnection = pool.getConnection.bind(pool);
    const holder = await originalGetConnection();
    const [held] = await holder.query<RowDataPacket[]>(`SELECT GET_LOCK(${lockSql}, 0) AS acquired`);
    assert.equal(Number(held[0]!.acquired), 1);
    let returnedConnections = 0;
    const acquire = subtest.mock.method(pool, "getConnection", async () => {
      const connection = await originalGetConnection();
      const release = connection.release.bind(connection);
      connection.release = () => { returnedConnections++; release(); };
      return connection;
    });
    try {
      await assert.rejects(() => api.commit({ id: batch.id }), expectedError("CONFLICT"));
      assert.equal(returnedConnections, 1);
      assert.deepEqual(await api.get({ id: batch.id }), batch);
      assert.equal(await auditCount(batch.id, "metadata_import.apply", "failure"), 1);
    } finally {
      acquire.mock.restore();
      await holder.query(`SELECT RELEASE_LOCK(${lockSql})`);
      holder.release();
    }

    let destroyedConnections = 0;
    const uncertainAcquisition = subtest.mock.method(pool, "getConnection", async () => {
      const connection = await originalGetConnection();
      const query = connection.query.bind(connection);
      const destroy = connection.destroy.bind(connection);
      connection.destroy = () => { destroyedConnections++; destroy(); };
      connection.query = (async (...args: Parameters<typeof query>) => {
        const result = await query(...args);
        const statement: unknown = args[0];
        if (typeof statement === "string" && statement.includes("GET_LOCK")) throw new Error("private-acquisition-detail");
        return result;
      }) as typeof connection.query;
      return connection;
    });
    try {
      await assert.rejects(() => api.commit({ id: batch.id }), expectedError("INTERNAL_SERVER_ERROR"));
      assert.equal(destroyedConnections, 1);
      assert.deepEqual(await api.get({ id: batch.id }), batch);
      const [failure] = await db.select().from(schema.auditLogs).where(orm.and(
        orm.eq(schema.auditLogs.targetId, String(batch.id)), orm.eq(schema.auditLogs.reason, "batch_apply_failed")
      ));
      assert.equal(failure!.outcome, "failure");
      assert.equal(JSON.stringify(failure).includes("private-acquisition-detail"), false);
    } finally { uncertainAcquisition.mock.restore(); }
    assert.deepEqual((await api.commit({ id: batch.id })).result, { created: 1, updated: 0, appliedRows: 1 });
    assert.equal(await auditCount(batch.id, "metadata_import.apply"), 1);
  });

  await t.test("list is bounded, ordered and only exposes safe summaries", async () => {
    const page = await api.list({ page: 1, pageSize: 20 });
    assert.equal(page.page, 1);
    assert.equal(page.pageSize, 20);
    assert.ok(page.items.length <= 20);
    assert.ok(page.total >= await batchCount());
    for (const item of page.items) {
      assert.equal("createdBy" in item, false);
      assert.equal("plan" in item, false);
      assert.equal("csv" in item, false);
      assert.equal(typeof item.summary.inputRows, "number");
      assert.deepEqual(Object.keys(item.summary).sort(), ["duplicateRows", "inputRows", "invalidRows", "validRows"]);
    }
    assert.deepEqual(page.items.map((item) => item.id), [...page.items].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id).map((item) => item.id));
    const first = await api.list({ page: 1, pageSize: 1 });
    const second = await api.list({ page: 2, pageSize: 1 });
    assert.notEqual(first.items[0]!.id, second.items[0]!.id);
  });
});
