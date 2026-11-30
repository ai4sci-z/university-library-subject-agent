import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("local index demo uses real files/parser, only its own jobs, and no model calls", { skip: !enabled, timeout: 120_000 }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const { db, pool } = await import("../src/db/client.ts");
  const s = await import("../src/db/schema.ts");
  const { and, eq, inArray, asc } = await import("drizzle-orm");
  const { seedResearchIndexDemo, assertResearchIndexDemoDatabase } = await import("../scripts/seed-research-index-demo.ts");
  const { LocalResearchObjectStore } = await import("../src/lib/research-object-store.ts");
  const { appRouter } = await import("../src/api/root.ts");
  const roles = ["user", "expert", "admin"] as const;
  t.after(async () => { await pool.end(); });

  async function fixture(st: TestContext) {
    const marker = `index-seed-${randomUUID()}`;
    const directory = await mkdtemp(join(tmpdir(), "index-seed-test-"));
    const actorIds: number[] = [];
    const actors: Array<{ id: number; name: string; role: typeof roles[number] }> = [];
    const accountNames = { user: `${marker}-user`, expert: `${marker}-expert`, admin: `${marker}-admin` };
    st.after(async () => {
      try {
        if (!actorIds.length) return;
        const projects = await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.ownerId, actorIds));
        const projectIds = projects.map((row) => row.id);
        if (projectIds.length) {
          const indexes = await db.select({ id: s.researchIndexJobs.id }).from(s.researchIndexJobs).where(inArray(s.researchIndexJobs.projectId, projectIds));
          if (indexes.length) await db.delete(s.auditLogs).where(and(eq(s.auditLogs.targetType, "research_index"), inArray(s.auditLogs.targetId, indexes.map((row) => String(row.id)))));
          await db.delete(s.researchIndexJobs).where(inArray(s.researchIndexJobs.projectId, projectIds));
          await db.delete(s.researchChunkEmbeddings).where(inArray(s.researchChunkEmbeddings.projectId, projectIds));
          await db.delete(s.researchSourceChunks).where(inArray(s.researchSourceChunks.projectId, projectIds));
          await db.update(s.researchParsedBlocks).set({ parentBlockId: null }).where(inArray(s.researchParsedBlocks.projectId, projectIds));
          await db.delete(s.researchParsedBlocks).where(inArray(s.researchParsedBlocks.projectId, projectIds));
          await db.delete(s.researchCorpusSourceHeads).where(inArray(s.researchCorpusSourceHeads.projectId, projectIds));
          await db.delete(s.researchIngestionJobs).where(inArray(s.researchIngestionJobs.projectId, projectIds));
          await db.delete(s.researchCorpusSources).where(inArray(s.researchCorpusSources.projectId, projectIds));
          await db.delete(s.sourceSnapshots).where(inArray(s.sourceSnapshots.projectId, projectIds));
          await db.delete(s.researchParserVersions).where(inArray(s.researchParserVersions.projectId, projectIds));
          await db.delete(s.researchSources).where(inArray(s.researchSources.projectId, projectIds));
          await db.delete(s.researchSourceObjects).where(inArray(s.researchSourceObjects.projectId, projectIds));
          await db.delete(s.researchCorpora).where(inArray(s.researchCorpora.projectId, projectIds));
          await db.delete(s.projectMembers).where(inArray(s.projectMembers.projectId, projectIds));
          await db.delete(s.researchProjects).where(inArray(s.researchProjects.id, projectIds));
        }
        await db.delete(s.auditLogs).where(inArray(s.auditLogs.actorId, actorIds));
        await db.delete(s.localUsers).where(inArray(s.localUsers.userId, actorIds));
        await db.delete(s.users).where(inArray(s.users.id, actorIds));
        assert.deepEqual(await db.select({ id: s.researchProjects.id }).from(s.researchProjects).where(inArray(s.researchProjects.ownerId, actorIds)), []);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    for (const role of roles) {
      const email = `${marker}-${role}@example.invalid`;
      const [inserted] = await db.insert(s.users).values({ name: `seed-${role}`, email, role });
      const actor = { id: Number(inserted.insertId), name: `seed-${role}`, role };
      actors.push(actor);
      actorIds.push(actor.id);
      await db.insert(s.localUsers).values({ userId: actor.id, username: accountNames[role], displayName: actor.name, role, email,
        passwordHash: "not-a-login-password-hash", status: "active" });
    }
    const objectStore = new LocalResearchObjectStore(directory);
    const options = { testAccountNames: accountNames, objectStore };
    return {
      actors, actorIds, directory, options,
      api: (index: number) => appRouter.createCaller({ user: actors[index]!, authMethod: "local" }),
      async projects() { return db.select().from(s.researchProjects).where(inArray(s.researchProjects.ownerId, actorIds)).orderBy(asc(s.researchProjects.id)); },
      async accounts() { return db.select().from(s.localUsers).where(inArray(s.localUsers.userId, actorIds)).orderBy(asc(s.localUsers.id)); },
      async state() {
        const projects = await this.projects();
        const projectIds = projects.map((row) => row.id);
        if (!projectIds.length) return { projects };
        return {
          projects,
          corpora: await db.select().from(s.researchCorpora).where(inArray(s.researchCorpora.projectId, projectIds)).orderBy(asc(s.researchCorpora.id)),
          sources: await db.select().from(s.researchCorpusSources).where(inArray(s.researchCorpusSources.projectId, projectIds)).orderBy(asc(s.researchCorpusSources.id)),
          objects: await db.select().from(s.researchSourceObjects).where(inArray(s.researchSourceObjects.projectId, projectIds)).orderBy(asc(s.researchSourceObjects.id)),
          ingestions: await db.select().from(s.researchIngestionJobs).where(inArray(s.researchIngestionJobs.projectId, projectIds)).orderBy(asc(s.researchIngestionJobs.id)),
          indexes: await db.select().from(s.researchIndexJobs).where(inArray(s.researchIndexJobs.projectId, projectIds)).orderBy(asc(s.researchIndexJobs.id)),
          chunks: await db.select().from(s.researchSourceChunks).where(inArray(s.researchSourceChunks.projectId, projectIds)).orderBy(asc(s.researchSourceChunks.id))
        };
      }
    };
  }

  await t.test("strict loopback host, port/database pairs and non-production allowlist", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      assert.deepEqual(assertResearchIndexDemoDatabase(`mysql://u:p@${host}:3306/subject_agent`, "development"), { isolated: false });
      assert.deepEqual(assertResearchIndexDemoDatabase(`mysql://u:p@${host}:3307/subject_agent_test`, "test"), { isolated: true });
    }
    for (const url of [
      "mysql://u:p@203.0.113.5:3306/subject_agent", "mysql://u:p@localhost.example.invalid:3307/subject_agent_test",
      "mysql://u:p@127.0.0.1:3306/subject_agent_test", "mysql://u:p@127.0.0.1:3307/subject_agent",
      "mysql://u:p@127.0.0.1:3308/subject_agent_test", "mysql://u:p@127.0.0.1/subject_agent",
      "mysql://u:p@127.0.0.1:3307/another_database", "postgres://u:p@127.0.0.1:3307/subject_agent_test",
      `${TEST_DATABASE_URL}?socketPath=/tmp/mysql.sock`, `${TEST_DATABASE_URL}#fragment`, "not-a-url"
    ]) assert.throws(() => assertResearchIndexDemoDatabase(url, "development"));
    assert.throws(() => assertResearchIndexDemoDatabase(TEST_DATABASE_URL, "production"));
    assert.throws(() => assertResearchIndexDemoDatabase(TEST_DATABASE_URL, "staging"));
  });

  await t.test("three accounts see two parsed files and real terminal index records; unrelated queued work is untouched", async (st) => {
    const f = await fixture(st);
    const accountsBefore = await f.accounts();
    const { createResearchIndexFixture } = await import("./fixtures/research-index-fixture.ts");
    const sentinel = await createResearchIndexFixture(st);
    const [unrelated] = await db.insert(s.researchIngestionJobs).values({
      publicId: randomUUID(), projectId: sentinel.projectId, corpusId: sentinel.corpusId,
      corpusSourceId: sentinel.source.corpusSourceId, snapshotId: sentinel.source.snapshotId,
      parserVersionId: sentinel.parserVersionId, requestKey: randomUUID(), inputHash: "a".repeat(64),
      createdBy: sentinel.owner.id, status: "queued", priority: 9999
    });
    const [sentinelBefore] = await db.select().from(s.researchIngestionJobs).where(eq(s.researchIngestionJobs.id, Number(unrelated.insertId)));
    let networkCalls = 0;
    st.mock.method(globalThis, "fetch", async () => { networkCalls += 1; throw new Error("seed must never call a model"); });
    const names = ["LLM_API_KEY", "LLM_BASE_URL", "RESEARCH_EMBED_MODEL", "RESEARCH_EMBED_MODEL_VERSION", "SILICONFLOW_API_KEY", "RESEARCH_EMBED_BASE_URL", "RESEARCH_EMBED_API_KEY"];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    st.after(() => { for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });
    process.env["LLM_API_KEY"] = "fake-key-seed-test";
    process.env.LLM_BASE_URL = "https://seed-protocol.invalid/v1";
    process.env.RESEARCH_EMBED_MODEL = "unused-seed-model";
    process.env.SILICONFLOW_API_KEY = "";
    process.env.RESEARCH_EMBED_BASE_URL = "https://seed-protocol.invalid/v1";
    process.env["RESEARCH_EMBED_API_KEY"] = "fake-key-seed-campus";
    const result = await seedResearchIndexDemo(f.options);
    assert.equal(result.modelCalls, 0);
    assert.equal(result.embedding, "not_configured_for_demo");
    assert.equal(networkCalls, 0, "ambient credentials must not activate embedding");
    assert.equal(result.results.length, 3);
    assert.ok(result.results.every((row) => row.status === "ready" && row.sources?.length === 2));
    assert.deepEqual(await f.accounts(), accountsBefore, "seed must not change login credentials or account state");
    const [sentinelAfter] = await db.select().from(s.researchIngestionJobs).where(eq(s.researchIngestionJobs.id, Number(unrelated.insertId)));
    assert.deepEqual(sentinelAfter, sentinelBefore, "even a higher-priority foreign job must not be claimed");
    const state = await f.state();
    assert.equal(state.projects.length, 3);
    assert.equal(state.ingestions!.length, 6);
    assert.ok(state.ingestions!.every((row) => row.status === "completed" && row.processedBlocks > 0 && row.processedChunks > 0 && row.attempt === 1));
    assert.ok(state.ingestions!.every((row) => (row.checkpoint as Record<string, unknown>).embeddingReason === "not_configured"));
    assert.ok(state.sources!.every((row) => row.status === "ready"));
    assert.equal(state.indexes!.length, 6);
    assert.deepEqual(state.indexes!.map((row) => [row.status, row.errorCode]), [
      ["cancelled", "cancelled"], ["failed", "not_configured"], ["cancelled", "cancelled"],
      ["failed", "not_configured"], ["cancelled", "cancelled"], ["failed", "not_configured"]
    ]);
    assert.ok(state.indexes!.every((row) => row.processedChunks === 0 && row.embeddedChunks === 0 && row.activeKey === null && row.leaseOwner === null));
    assert.ok(state.chunks!.every((row) => row.strategy === "character-block-aware" && row.parsedBlockId !== null && row.content.includes("合成")));
    for (const object of state.objects!) {
      assert.ok(await f.options.objectStore.exists(object.storageKey));
      const bytes = await f.options.objectStore.read(object.storageKey);
      assert.equal(bytes.length, object.byteSize);
      assert.match(bytes.toString("utf8"), /合成/);
    }
    assert.deepEqual(await db.select({ id: s.researchChunkEmbeddings.id }).from(s.researchChunkEmbeddings)
      .where(inArray(s.researchChunkEmbeddings.projectId, state.projects.map((row) => row.id))), []);
    delete process.env.LLM_API_KEY;
    delete process.env.RESEARCH_EMBED_BASE_URL;
    delete process.env.RESEARCH_EMBED_API_KEY;
    delete process.env.RESEARCH_EMBED_MODEL;
    delete process.env.RESEARCH_EMBED_MODEL_VERSION;
    for (let index = 0; index < 3; index += 1) {
      const project = state.projects[index]!;
      const corpus = state.corpora![index]!;
      const projects = await f.api(index).researchProjects.list({ status: "active" });
      assert.ok(projects.items.some((item) => item.id === project.id && item.title.startsWith("[本地索引演示]")));
      assert.equal((await f.api(index).researchCorpora.ingestions.list({ projectId: project.id, corpusId: corpus.id })).items.length, 2);
      const status = await f.api(index).researchCorpora.indexes.status({ projectId: project.id, corpusId: corpus.id });
      assert.equal(status.configured, false);
      assert.equal(status.activeCount, 0);
      assert.equal(status.items.length, 2);
      assert.equal(status.summary.ready, 0);
      assert.ok(status.summary.pending >= 2);
      const search = await f.api(index).researchCorpora.chunks.search({ projectId: project.id, corpusId: corpus.id, query: "来源核验" });
      assert.equal(search.mode, "keyword_fallback");
      assert.equal(search.degradedReason, "not_configured");
      assert.ok(search.items.length > 0 && search.items.every((item) => item.originalFilename));
      await assert.rejects(f.api((index + 1) % 3).researchCorpora.indexes.status({ projectId: project.id, corpusId: corpus.id }), { code: "NOT_FOUND" });
    }
    assert.equal(networkCalls, 0);
  });

  await t.test("repeat run is idempotent and preserves user-renamed project/corpus metadata", async (st) => {
    const f = await fixture(st);
    await seedResearchIndexDemo(f.options);
    const original = await f.state();
    await db.update(s.researchProjects).set({ title: "用户自定义项目标题", description: "用户自己的说明" }).where(eq(s.researchProjects.id, original.projects[0]!.id));
    await db.update(s.researchCorpora).set({ name: "用户自己的语料库名称", description: "用户修改的描述" }).where(eq(s.researchCorpora.id, original.corpora![0]!.id));
    const before = await f.state();
    const rerun = await seedResearchIndexDemo(f.options);
    assert.ok(rerun.results.every((row) => row.status === "ready" && row.sources!.every((source) => source.index!.preserved)));
    assert.deepEqual(await f.state(), before, "stable corpus identity must survive renaming without overwrites or duplicates");
  });

  await t.test("archived project, archived corpus and revoked source remain as the user left them", async (st) => {
    const f = await fixture(st);
    await seedResearchIndexDemo(f.options);
    const original = await f.state();
    await db.update(s.researchProjects).set({ status: "archived", archivedAt: new Date() }).where(eq(s.researchProjects.id, original.projects[0]!.id));
    await db.update(s.researchCorpora).set({ status: "archived", archivedAt: new Date() }).where(eq(s.researchCorpora.id, original.corpora![1]!.id));
    await db.update(s.researchCorpusSources).set({ status: "revoked" }).where(eq(s.researchCorpusSources.id, original.sources![4]!.id));
    await db.update(s.researchSourceObjects).set({ revokedAt: new Date() }).where(eq(s.researchSourceObjects.id, original.sources![4]!.objectId));
    const before = await f.state();
    const rerun = await seedResearchIndexDemo(f.options);
    assert.deepEqual(rerun.results.map((row) => row.status), ["project_archived", "corpus_archived", "preserved_or_incomplete"]);
    assert.deepEqual(await f.state(), before);
  });

  await t.test("disabled accounts and changed membership are never re-enabled or promoted", async (st) => {
    const f = await fixture(st);
    await db.update(s.localUsers).set({ status: "disabled" }).where(eq(s.localUsers.userId, f.actors[0]!.id));
    const seeded = await seedResearchIndexDemo(f.options);
    assert.equal(seeded.results[0]!.status, "account_state_preserved");
    const projects = await f.projects();
    assert.equal(projects.length, 2);
    assert.ok(projects.every((project) => project.ownerId !== f.actors[0]!.id));
    await db.update(s.projectMembers).set({ role: "viewer" }).where(and(eq(s.projectMembers.projectId, projects[0]!.id), eq(s.projectMembers.userId, f.actors[1]!.id)));
    const before = await f.state();
    const rerun = await seedResearchIndexDemo(f.options);
    assert.equal(rerun.results[1]!.status, "membership_changed");
    assert.deepEqual(await f.state(), before);
    const [membership] = await db.select().from(s.projectMembers).where(eq(s.projectMembers.projectId, projects[0]!.id));
    assert.equal(membership!.role, "viewer");
  });

  await t.test("a real file read failure is recorded terminally, never left queued for another worker", async (st) => {
    const f = await fixture(st);
    class InterruptedObjectStore extends LocalResearchObjectStore {
      first = true;
      override async read(key: string) {
        if (this.first) { this.first = false; throw Object.assign(new Error("synthetic EIO fault"), { code: "EIO" }); }
        return super.read(key);
      }
    }
    const result = await seedResearchIndexDemo({ ...f.options, objectStore: new InterruptedObjectStore(f.directory) });
    assert.equal(result.results[0]!.status, "preserved_or_incomplete");
    const state = await f.state();
    assert.equal(state.ingestions![0]!.status, "failed");
    assert.equal(state.ingestions![0]!.errorCode, "io_eio");
    assert.equal(state.ingestions![0]!.nextAttemptAt, null);
    assert.ok(state.ingestions!.every((row) => !["queued", "running"].includes(row.status)));
    assert.ok(state.indexes!.every((row) => !["queued", "running"].includes(row.status)));
    assert.equal(state.indexes!.length, 5);
    const before = await f.state();
    await seedResearchIndexDemo(f.options);
    assert.deepEqual(await f.state(), before, "rerun must not silently reset a failed ingestion");
  });
});
