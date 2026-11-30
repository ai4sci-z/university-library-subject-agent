import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Manuscript export requires the isolated 127.0.0.1:3307 DATABASE_URL");
}

test("Saved manuscript export: exact revision, read ACL and atomic disclosure audit", { skip: !enabled, timeout: 60_000 }, async t => {
  const previousEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  t.after(() => { if (previousEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnvironment; });
  const { db, pool } = await import("../src/db/client.ts");
  type TransactionCallback = Parameters<typeof db.transaction>[0];
  type TransactionConfig = Parameters<typeof db.transaction>[1];
  const schema = await import("../src/db/schema.ts");
  const { and, asc, desc, eq, inArray } = await import("drizzle-orm");
  const { appRouter } = await import("../src/api/root.ts");
  const { fetchRequestHandler } = await import("@trpc/server/adapters/fetch");
  const { seedResearchTestUsers, removeResearchTestUsers } = await import("./fixtures/research-test-users.ts");
  const { normalizeManuscriptSections } = await import("../src/lib/manuscript-sections.ts");
  const userIds = [989_851, 989_852, 989_853];
  const [ownerId, readerId, outsiderId] = userIds;
  const marker = randomUUID();
  const projectIds: number[] = [];
  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: "Synthetic export user", role }, authMethod: "local" as const,
    requestId: marker, clientAddressHash: "manuscript-export-test"
  });
  const owner = appRouter.createCaller(context(ownerId!));
  const reader = appRouter.createCaller(context(readerId!));
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  t.after(async () => {
    try {
      if (projectIds.length) {
        const scope = inArray(schema.researchManuscripts.projectId, projectIds);
        const drafts = await db.select({ id: schema.manuscriptDrafts.id }).from(schema.manuscriptDrafts)
          .where(inArray(schema.manuscriptDrafts.projectId, projectIds));
        if (drafts.length) await db.delete(schema.manuscriptDraftSections).where(inArray(schema.manuscriptDraftSections.draftId, drafts.map(row => row.id)));
        await db.delete(schema.manuscriptDrafts).where(inArray(schema.manuscriptDrafts.projectId, projectIds));
        await db.delete(schema.manuscriptSections).where(inArray(schema.manuscriptSections.projectId, projectIds));
        await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(scope);
        const revisions = await db.select({ id: schema.manuscriptRevisions.id }).from(schema.manuscriptRevisions)
          .where(inArray(schema.manuscriptRevisions.projectId, projectIds)).orderBy(desc(schema.manuscriptRevisions.id));
        for (const revision of revisions) await db.delete(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.id, revision.id));
        await db.delete(schema.researchManuscripts).where(scope);
        await db.delete(schema.projectMembers).where(inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.requestId, marker));
      await removeResearchTestUsers(userIds);
      assert.equal(external.mock.callCount(), 0);
    } finally { await pool.end(); }
  });
  await seedResearchTestUsers(userIds.map(id => ({ id })));
  const project = await owner.researchProjects.create({ title: `Export-${marker}` });
  projectIds.push(project.id);
  const otherProject = await owner.researchProjects.create({ title: `Export-other-${marker}` });
  projectIds.push(otherProject.id);
  await db.insert(schema.projectMembers).values({ projectId: project.id, userId: readerId!, role: "viewer" });
  const created = await owner.researchManuscripts.create({ projectId: project.id, title: "SAVED-TITLE", firstHeading: "Introduction" });
  const input = { projectId: project.id, manuscriptId: created.id, revisionId: created.revisionId, format: "json" as const };
  const sections = normalizeManuscriptSections(Array.from({ length: 10 }, (_, index) => ({
    sectionKey: `section_${9 - index}`, heading: `Heading ${index}`, level: index % 6 + 1,
    content: `${String(index).repeat(49_981)}\nTHE-END-${index}`
  })));
  const saved = await owner.researchManuscripts.commitRevision({
    ...input, manuscriptVersion: created.version, baseRevisionId: created.revisionId,
    idempotencyKey: randomUUID(), sections
  });
  input.revisionId = saved.revisionId;
  const current = await owner.researchManuscripts.commitRevision({
    ...input, manuscriptVersion: saved.version, baseRevisionId: saved.revisionId,
    idempotencyKey: randomUUID(), sections: [{ sectionKey: "current_head", heading: "Current", level: 1, content: "CURRENT-ONLY" }]
  });
  await owner.researchDrafts.save({
    ...input, baseRevisionId: current.revisionId, expectedVersion: 0, requestKey: randomUUID(),
    sections: [{ sectionKey: "draft_only", heading: "Draft", level: 1, content: "UNCOMMITTED-ONLY" }]
  });
  const sibling = await owner.researchManuscripts.create({ projectId: project.id, title: "Sibling" });
  const foreign = await owner.researchManuscripts.create({ projectId: otherProject.id, title: "Foreign" });
  const audits = () => db.select().from(schema.auditLogs).where(and(
    eq(schema.auditLogs.requestId, marker), eq(schema.auditLogs.action, "research_manuscript.export")
  )).orderBy(asc(schema.auditLogs.id));

  await t.test("old revision exports all 500000 characters in order and audits metadata under shared locks", async st => {
    const statements: string[] = [];
    const getConnection = pool.getConnection.bind(pool);
    const tracked = new WeakSet<object>();
    st.mock.method(pool, "getConnection", async () => {
      const connection = await getConnection();
      if (!tracked.has(connection)) {
        tracked.add(connection);
        const query = connection.query.bind(connection);
        st.mock.method(connection, "query", (options: any, values: any) => {
          statements.push(typeof options === "string" ? options : options.sql);
          return query(options, values);
        });
      }
      return connection;
    });
    for (const format of ["txt", "json"] as const) {
      statements.length = 0;
      const result = await reader.researchManuscripts.exportRevision({ ...input, format });
      assert.equal(result.revisionId, saved.revisionId);
      assert.equal(result.revisionNo, saved.revisionNo);
      assert.equal(result.contentHash, saved.contentHash);
      assert.equal(result.characterCount, 500_000);
      assert.equal(result.sectionCount, sections.length);
      assert.equal(result.fileName, `manuscript-${created.id}-revision-${saved.revisionId}-v2.${format}`);
      assert.equal(result.mimeType, format === "txt" ? "text/plain;charset=utf-8" : "application/json;charset=utf-8");
      assert.doesNotMatch(result.content, /CURRENT-ONLY|UNCOMMITTED-ONLY/);
      if (format === "json") {
        assert.equal(JSON.parse(result.content).schemaVersion, "manuscript-revision-export-v1");
        assert.deepEqual(JSON.parse(result.content).sections, sections);
      } else assert.ok(result.content.endsWith(sections.map(section => `${section.heading}\n\n${section.content}`).join("\n\n")));
      const lockedTables = statements.filter(sql => /for share/i.test(sql)).map(sql => sql.match(/from `([^`]+)`/i)?.[1]);
      assert.deepEqual(lockedTables, ["research_projects", "project_members", "research_manuscripts", "manuscript_revisions", "manuscript_sections"]);
      assert.ok(statements.findIndex(sql => /insert into `audit_logs`/i.test(sql)) > statements.findIndex(sql => /from `manuscript_sections`/i.test(sql)));
      assert.doesNotMatch(statements.join("\n"), /\bfor update\b|^(update|delete) /im);
      const audit = (await audits()).at(-1)!;
      assert.equal(audit.actorId, readerId);
      assert.equal(audit.targetId, String(saved.revisionId));
      assert.equal(audit.targetType, "manuscript_revision");
      assert.deepEqual(audit.afterValue, {
        projectId: project.id, manuscriptId: created.id, revisionId: saved.revisionId, revisionNo: saved.revisionNo,
        revisionHash: saved.contentHash, sectionCount: sections.length, characterCount: 500_000, format
      });
      assert.doesNotMatch(JSON.stringify(audit), /SAVED-TITLE|Heading|THE-END|CURRENT-ONLY|UNCOMMITTED-ONLY/);
    }
    assert.equal((await audits()).length, 2);
    assert.equal((await owner.researchManuscripts.byId(input))?.currentRevision.id, current.revisionId);
  });

  await t.test("strict format, identifiers and field allowlist reject invalid requests without audit", async () => {
    const before = await audits();
    for (const invalid of [{ ...input, format: "docx" }, { ...input, format: undefined },
      { ...input, revisionId: String(saved.revisionId) }, { ...input, projectId: 0 },
      { ...input, manuscriptId: 1.5 }, { ...input, sections: [] }]) {
      await assert.rejects(owner.researchManuscripts.exportRevision(invalid as never), { code: "BAD_REQUEST" });
    }
    await assert.rejects(appRouter.createCaller({ user: null, authMethod: null }).researchManuscripts.exportRevision(input), { code: "UNAUTHORIZED" });
    assert.deepEqual(await audits(), before);
  });

  await t.test("project/manuscript/revision lineage and nonmember/admin isolation are enforced", async () => {
    const before = await audits();
    for (const invalid of [{ ...input, projectId: otherProject.id }, { ...input, manuscriptId: foreign.id },
      { ...input, revisionId: foreign.revisionId }, { ...input, revisionId: sibling.revisionId }]) {
      await assert.rejects(owner.researchManuscripts.exportRevision(invalid), { code: "NOT_FOUND" });
    }
    for (const role of ["user", "admin"] as const) {
      await assert.rejects(appRouter.createCaller(context(outsiderId!, role)).researchManuscripts.exportRevision(input), { code: "NOT_FOUND" });
    }
    assert.deepEqual(await audits(), before);
  });

  await t.test("revocation after successful preflight is rechecked inside the export transaction", async st => {
    const before = await audits();
    const transaction = db.transaction.bind(db);
    let entered = false;
    st.mock.method(db, "transaction", async (callback: TransactionCallback, config: TransactionConfig) => {
      entered = true;
      await db.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, project.id), eq(schema.projectMembers.userId, readerId!)));
      return transaction(callback, config);
    });
    try {
      await assert.rejects(reader.researchManuscripts.exportRevision(input), { code: "NOT_FOUND" });
      assert.equal(entered, true, "Revocation must occur after the successful access preflight");
      assert.deepEqual(await audits(), before);
    } finally {
      await db.insert(schema.projectMembers).values({ projectId: project.id, userId: readerId!, role: "reviewer" });
    }
  });

  await t.test("read-only members retain archived project and manuscript history access", async () => {
    await db.update(schema.researchProjects).set({ status: "archived", archivedAt: new Date() }).where(eq(schema.researchProjects.id, project.id));
    await db.update(schema.researchManuscripts).set({ archivedAt: new Date() }).where(eq(schema.researchManuscripts.id, created.id));
    try {
      assert.equal((await reader.researchManuscripts.revisionById(input)).revision.id, saved.revisionId);
      const result = await reader.researchManuscripts.exportRevision(input);
      assert.equal(result.revisionId, saved.revisionId);
      assert.deepEqual(JSON.parse(result.content).sections, sections);
    } finally {
      await db.update(schema.researchProjects).set({ status: "active", archivedAt: null }).where(eq(schema.researchProjects.id, project.id));
      await db.update(schema.researchManuscripts).set({ archivedAt: null }).where(eq(schema.researchManuscripts.id, created.id));
    }
  });

  await t.test("audit insert failure returns HTTP errors with zero export results or text in either format", async st => {
    const before = await audits();
    const transaction = db.transaction.bind(db);
    let auditAttempts = 0;
    st.mock.method(db, "transaction", (callback: TransactionCallback, config: TransactionConfig) => transaction(async tx => {
      const insert = tx.insert.bind(tx);
      st.mock.method(tx, "insert", (table: Parameters<typeof tx.insert>[0]) => {
        if (table === schema.auditLogs) { auditAttempts += 1; throw new Error("Synthetic audit insert failure"); }
        return insert(table);
      });
      return callback(tx);
    }, config));
    for (const format of ["txt", "json"] as const) {
      const response = await fetchRequestHandler({
        endpoint: "/api/trpc", router: appRouter, createContext: () => context(readerId!),
        req: new Request("http://localhost/api/trpc/researchManuscripts.exportRevision", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...input, format })
        })
      });
      assert.equal(response.status, 500);
      const text = await response.text();
      const body = JSON.parse(text);
      assert.equal(body.error.data.code, "INTERNAL_SERVER_ERROR");
      assert.equal("result" in body, false);
      assert.doesNotMatch(text, /SAVED-TITLE|Heading|THE-END|CURRENT-ONLY|UNCOMMITTED-ONLY|Synthetic audit|fileName|mimeType/);
    }
    assert.equal(auditAttempts, 2);
    assert.deepEqual(await audits(), before);
  });
});
