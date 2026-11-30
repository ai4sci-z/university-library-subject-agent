import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Context, UserRole } from "../src/trpc.js";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("Q-P1-12 resource metadata follows the persisted administrator API lifecycle", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Resource lifecycle writes require the isolated 3307 test database");
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.js"), import("../src/db/client.js"), import("../src/db/schema.js"), import("drizzle-orm")
  ]);
  const marker = `resource-metadata-${randomUUID()}`;
  const actorIds: number[] = [];
  const resourceIds: number[] = [];
  t.after(async () => {
    try {
      // Only this run's rows are removed; the shared test database stays intact.
      if (resourceIds.length) await db.delete(schema.resources).where(orm.inArray(schema.resources.id, resourceIds));
      await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
      if (actorIds.length) await db.delete(schema.users).where(orm.inArray(schema.users.id, actorIds));
    } finally { await pool.end(); }
  });
  const actorByRole = new Map<UserRole, number>();
  for (const role of ["admin", "user", "expert"] as const) {
    const [actor] = await db.insert(schema.users).values({ name: `Metadata ${role}`, email: `${marker}-${role}@example.test`, role });
    actorIds.push(Number(actor.insertId));
    actorByRole.set(role, Number(actor.insertId));
  }
  const contextFor = (role: UserRole | null): Context => ({
    user: role ? { id: actorByRole.get(role)!, name: `Metadata ${role}`, role } : null,
    authMethod: role ? "local" : null, requestId: marker
  });
  const admin = appRouter.createCaller(contextFor("admin")).resources;
  const publicApi = appRouter.createCaller(contextFor(null)).resources;
  const baseInput = {
    title: `${marker}-initial`, subject: "工学", resourceType: "paper" as const,
    author: "Metadata lifecycle authors", description: "Original research metadata fixture",
    sourceName: "Metadata fixture publisher", url: "https://resources.example.test/papers/initial",
    publicationYear: 2025, rightsStatus: "official_link_only" as const,
    doi: "10.1234/metadata-lifecycle", tags: ["metadata", "lifecycle"], citations: 7, isFeatured: true
  };
  const changes = {
    title: `${marker}-updated`, subject: "理学", description: "Revised research metadata fixture",
    sourceName: "Revised fixture publisher", url: "https://resources.example.test/papers/revised",
    publicationYear: 2026, rightsStatus: "open_access" as const, tags: ["updated"], citations: 0, isFeatured: false
  };
  const updatedInput = { ...baseInput, ...changes };
  type Resource = typeof schema.resources.$inferSelect;
  const metadataKeys = ["title", "subject", "resourceType", "author", "description", "sourceName", "url", "publicationYear", "rightsStatus"] as const;
  const read = async (id: number) => {
    const [row] = await db.select().from(schema.resources).where(orm.eq(schema.resources.id, id));
    assert.ok(row, "The resource must actually exist in MySQL");
    return row;
  };
  const audits = () => db.select().from(schema.auditLogs).where(orm.and(
    orm.eq(schema.auditLogs.requestId, marker), orm.eq(schema.auditLogs.targetType, "resource")
  )).orderBy(schema.auditLogs.id);
  const expectCode = (code: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  };
  const assertMetadata = (row: Resource, input: typeof baseInput | typeof updatedInput, status: Resource["status"]) => {
    assert.equal(row.status, status);
    for (const [field, value] of Object.entries(input)) {
      assert.deepEqual(row[field as keyof Resource], value, `Persisted ${field} must match the submitted business value`);
    }
    // Expected contract is independent of buildResourceMetadata: stale snapshots
    // must fail even when the same helper is used by every lifecycle operation.
    assert.deepEqual(row.metadata, {
      schemaVersion: "academic-metadata-v1", model: "resource", adapter: "resource-admin-v1",
      fields: Object.fromEntries(metadataKeys.map((key) => [key, row[key]])),
      requiredFields: ["title", "subject", "resourceType", "rightsStatus"], valid: true, missingFields: []
    });
    assert.ok(row.verifiedAt instanceof Date);
  };
  const expectHidden = async (id: number) => {
    await assert.rejects(() => publicApi.byId({ id }), expectCode("NOT_FOUND"));
    const search = await publicApi.unifiedSearch({ keyword: marker, type: "paper", page: 1, pageSize: 20 });
    assert.equal(search.items.some((row) => row.sourceKind === "resource" && row.id === id), false);
  };
  const assertRejectedUpdates = async (id: number) => {
    const before = await read(id);
    const auditBefore = await audits();
    const uncheckedUpdate = (input: unknown) => admin.update(input as Parameters<typeof admin.update>[0]);
    for (const changes of [
      { title: "" }, { subject: "" }, { resourceType: "journal" }, { rightsStatus: "unchecked" },
      { url: "http://resources.example.test/insecure" }, { publicationYear: 2101 }, { publicationYear: 2026.5 },
      { citations: -1 }, { title: null }, { status: "published" }, { metadata: { valid: true, fields: { title: "forged" } } },
      { unknownField: "unexpected" }
    ]) {
      await assert.rejects(() => uncheckedUpdate({ id, ...changes }), expectCode("BAD_REQUEST"));
      assert.deepEqual(await read(id), before, `Rejected ${Object.keys(changes).join(",")} must not change any persisted field`);
      assert.deepEqual(await audits(), auditBefore, "Rejected updates must not create mutation audits");
    }
  };
  const assertForbiddenUpdates = async (id: number) => {
    const before = await read(id);
    const auditBefore = await audits();
    for (const role of [null, "user", "expert"] as const) {
      const caller = appRouter.createCaller(contextFor(role)).resources;
      await assert.rejects(() => caller.update({ id, title: `${marker}-forbidden-${role}` }), expectCode(role ? "FORBIDDEN" : "UNAUTHORIZED"));
      assert.deepEqual(await read(id), before);
      assert.deepEqual(await audits(), auditBefore);
    }
  };
  let id = 0;
  let createdSnapshot: Resource;
  let updatedSnapshot: Resource;

  await t.test("admin create persists a pending paper with a complete valid resource metadata snapshot", async () => {
    const contract = await publicApi.metadataContract();
    assert.equal(contract.schemaVersion, "academic-metadata-v1");
    const resourceContract = contract.models.find((model) => model.name === "resource");
    assert.equal(resourceContract?.adapter, "resource-admin-v1");
    assert.deepEqual(resourceContract?.fields.filter((field) => field.required).map((field) => field.key), ["title", "subject", "resourceType", "rightsStatus"]);
    const created = await admin.create(baseInput);
    assert.equal(created.ok, true);
    id = created.id;
    resourceIds.push(id);
    createdSnapshot = await read(id);
    assertMetadata(createdSnapshot, baseInput, "pending");
    const queue = await admin.adminList({ keyword: marker, status: "pending", page: 1, pageSize: 20 });
    assert.deepEqual(queue.items.find((row) => row.id === id)?.metadata, createdSnapshot.metadata);
    await expectHidden(id);
  });

  await t.test("admin partial update refreshes metadata from changed and retained persisted business fields", async () => {
    assert.deepEqual(await admin.update({ id, ...changes }), { ok: true, id });
    updatedSnapshot = await read(id);
    assertMetadata(updatedSnapshot, updatedInput, "pending");
    assert.notDeepEqual(updatedSnapshot.metadata, createdSnapshot.metadata);
    assert.equal(updatedSnapshot.author, createdSnapshot.author);
    assert.equal(updatedSnapshot.doi, createdSnapshot.doi);
    const queue = await admin.adminList({ keyword: marker, status: "pending", page: 1, pageSize: 20 });
    assert.deepEqual(queue.items.find((row) => row.id === id)?.metadata, updatedSnapshot.metadata);
    await expectHidden(id);
  });

  await t.test("invalid pending updates cannot change business fields, metadata, status or mutation audits", () => assertRejectedUpdates(id));
  await t.test("anonymous, user and expert pending updates have zero persistence effects", () => assertForbiddenUpdates(id));

  await t.test("approve publishes current metadata and public byId/unifiedSearch reflect the approved record", async () => {
    assert.deepEqual(await admin.approve({ id, expectedStatus: "pending" }), { ok: true, id, status: "published", changed: true, userId: null, title: updatedInput.title });
    const approved = await read(id);
    assertMetadata(approved, updatedInput, "published");
    assert.deepEqual(approved.metadata, updatedSnapshot.metadata);
    const publicDetail = await publicApi.byId({ id });
    assert.deepEqual(publicDetail, approved);
    const search = await publicApi.unifiedSearch({ keyword: updatedInput.title, type: "paper", subject: updatedInput.subject, fromYear: 2026, toYear: 2026, page: 1, pageSize: 20 });
    assert.equal(search.total, 1);
    assert.deepEqual(search.sources, { resources: 1, catalogs: 0, experts: 0 });
    assert.equal(search.items.length, 1);
    const item = search.items[0]!;
    assert.equal(item.id, id);
    assert.equal(item.sourceKind, "resource");
    assert.equal(item.detailPath, `/resources/db-resource-${id}`);
    for (const key of ["title", "subject", "resourceType", "author", "sourceName", "url", "publicationYear"] as const) {
      assert.equal(item[key], approved[key]);
    }
    const oldSearch = await publicApi.unifiedSearch({ keyword: baseInput.title, type: "paper", page: 1, pageSize: 20 });
    assert.equal(oldSearch.total, 0);
    assert.deepEqual((await audits()).map((audit) => [audit.action, audit.targetId, audit.outcome]), [
      ["resource.create", String(id), "success"], ["resource.update", String(id), "success"], ["resource.approve", String(id), "success"]
    ]);
  });

  await t.test("invalid published updates preserve the approved metadata and public record", async () => {
    const before = await publicApi.byId({ id });
    await assertRejectedUpdates(id);
    assert.deepEqual(await publicApi.byId({ id }), before);
  });
  await t.test("anonymous, user and expert published updates have zero persistence effects", () => assertForbiddenUpdates(id));

  // Separate fixtures preserve the verified lifecycle even if a rejection
  // regression accepts a destructive field update.
  for (const status of ["pending", "published"] as const) {
    for (const field of ["title", "subject"] as const) {
      await t.test(`whitespace-only ${field} is rejected for a ${status} resource without effects`, async (subtest) => {
        const fixture = await admin.create({ ...baseInput, title: `${marker}-blank-${status}-${field}` });
        resourceIds.push(fixture.id);
        if (status === "published") await admin.approve({ id: fixture.id, expectedStatus: "pending" });
        const before = await read(fixture.id);
        const auditBefore = await audits();
        const outcome = await admin.update({ id: fixture.id, [field]: "   " }).then(
          () => "OK", (error: unknown) => (error as { code?: string }).code
        );
        const after = await read(fixture.id);
        if (outcome !== "BAD_REQUEST") {
          const metadata = after.metadata as { valid?: boolean; missingFields?: string[] } | null;
          subtest.diagnostic(JSON.stringify({ status, field, outcome, persistedWhitespace: after[field] === "   ",
            metadataValid: metadata?.valid, missingFields: metadata?.missingFields }));
        }
        assert.equal(outcome, "BAD_REQUEST", "Required business fields must reject whitespace before persistence");
        assert.deepEqual(after, before);
        assert.deepEqual(await audits(), auditBefore);
      });
    }
  }
});
