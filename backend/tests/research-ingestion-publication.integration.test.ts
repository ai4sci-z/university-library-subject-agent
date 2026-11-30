import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { PreparedResearchObject, StoredResearchObject } from "../src/lib/research-object-store.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("Q43 ingestion publication persists ownership before publish and recovers without parse attempts", {
  skip: !enabled, timeout: 180_000
}, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Publication tests require the isolated database");
  // Keep DB-owning imports behind the database guard, including the user fixture.
  const [{ db, pool }, schema, { and, eq, inArray }, store, objects, users, { researchCorporaRouter }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-ingestion-store.ts"),
    import("../src/lib/research-object-store.ts"), import("./fixtures/research-test-users.ts"),
    import("../src/api/research-corpora.ts")
  ]);
  const ownerId = 994_431;
  const editorId = 994_432;
  const marker = randomUUID();
  const owner = { id: ownerId, name: "Publication fixture owner", role: "user" as const };
  const editor = { id: editorId, name: "Publication fixture editor", role: "user" as const };
  const context = { user: owner, authMethod: "local" as const, requestId: marker, clientAddressHash: "publication-test" };
  const caller = researchCorporaRouter.createCaller(context);
  const root = await mkdtemp(join(tmpdir(), "research-publication-test-"));
  const objectStore = new objects.LocalResearchObjectStore(join(root, "objects"));
  const projectIds = new Set<number>();
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { fetchCalls++; throw new Error("Publication recovery must stay offline"); });

  async function cleanup(ids: number[]) {
    if (!ids.length) return;
    await db.delete(schema.researchChunkEmbeddings).where(inArray(schema.researchChunkEmbeddings.projectId, ids));
    await db.delete(schema.researchCorpusSourceHeads).where(inArray(schema.researchCorpusSourceHeads.projectId, ids));
    await db.delete(schema.researchSourceChunks).where(inArray(schema.researchSourceChunks.projectId, ids));
    await db.update(schema.researchParsedBlocks).set({ parentBlockId: null }).where(inArray(schema.researchParsedBlocks.projectId, ids));
    await db.delete(schema.researchParsedBlocks).where(inArray(schema.researchParsedBlocks.projectId, ids));
    await db.delete(schema.researchIngestionJobs).where(inArray(schema.researchIngestionJobs.projectId, ids));
    await db.delete(schema.researchCorpusSources).where(inArray(schema.researchCorpusSources.projectId, ids));
    await db.delete(schema.sourceSnapshots).where(inArray(schema.sourceSnapshots.projectId, ids));
    await db.delete(schema.researchParserVersions).where(inArray(schema.researchParserVersions.projectId, ids));
    await db.delete(schema.researchSourceObjects).where(inArray(schema.researchSourceObjects.projectId, ids));
    await db.delete(schema.researchSources).where(inArray(schema.researchSources.projectId, ids));
    await db.delete(schema.researchCorpora).where(inArray(schema.researchCorpora.projectId, ids));
    await db.delete(schema.projectMembers).where(inArray(schema.projectMembers.projectId, ids));
    await db.delete(schema.researchProjects).where(inArray(schema.researchProjects.id, ids));
    ids.forEach((id) => projectIds.delete(id));
  }
  t.after(async () => {
    try {
      await cleanup([...projectIds]);
      await db.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, [ownerId, editorId]));
      await users.removeResearchTestUsers([ownerId, editorId]);
      assert.equal(fetchCalls, 0, "Neither activation nor recovery may call a model or network service");
    } finally {
      await pool.end();
      await rm(root, { recursive: true, force: true });
    }
  });
  await users.seedResearchTestUsers([{ id: ownerId }, { id: editorId }]);
  const existingQueue = await db.select({ id: schema.researchIngestionJobs.id }).from(schema.researchIngestionJobs)
    .where(inArray(schema.researchIngestionJobs.status, ["queued", "running"])).limit(1);
  assert.equal(existingQueue.length, 0, "Run with exclusive isolated-DB ownership; never claim another suite's jobs");

  async function scenario(name: string, run: (subtest: TestContext) => Promise<void>) {
    await t.test(name, async (subtest) => {
      const previous = new Set(projectIds);
      try { await run(subtest); }
      finally { await cleanup([...projectIds].filter((id) => !previous.has(id))); }
    });
  }
  async function project() {
    const [created] = await db.insert(schema.researchProjects).values({ ownerId, title: `Publication ${marker}` });
    const projectId = Number(created.insertId);
    projectIds.add(projectId);
    await db.insert(schema.projectMembers).values([
      { projectId, userId: ownerId, role: "owner" }, { projectId, userId: editorId, role: "editor" }
    ]);
    const [corpus] = await db.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId, name: "Publication fixture", createdBy: ownerId });
    return { projectId, corpusId: Number(corpus.insertId) };
  }
  async function prepare(bytes = Buffer.from(`# Publication fixture\n\n${randomUUID()}\n`)) {
    const sourcePath = join(root, `${randomUUID()}.md`);
    await writeFile(sourcePath, bytes, { flag: "wx", mode: 0o600 });
    const prepared = await objectStore.prepareFile({ sourcePath, originalFilename: "fixture.md", declaredMimeType: "text/markdown" });
    return { prepared, bytes, sourcePath };
  }
  async function register(target: Awaited<ReturnType<typeof project>>, options: {
    prepared?: PreparedResearchObject; actor?: typeof owner; requestKey?: string; legacy?: boolean;
  } = {}) {
    const prepared = options.prepared ?? (await prepare()).prepared;
    const actor = options.actor ?? owner;
    const requestKey = options.requestKey ?? randomUUID();
    const registration = await store.createOrReuseResearchIngestion({
      ...target, actor, requestKey, license: "fixture-owner-confirmed", auditContext: context,
      stored: { ...prepared, created: false }, ...(options.legacy ? {} : { deferPublication: true })
    });
    return { ...target, prepared, actor, requestKey, registration };
  }
  type Fixture = Awaited<ReturnType<typeof register>>;
  async function job(fixture: Fixture) {
    const row = await store.findResearchIngestionJob(fixture.registration.job.id);
    assert.ok(row);
    return row;
  }
  async function activate(fixture: Fixture, publish: () => Promise<StoredResearchObject> = fixture.prepared.publish) {
    const current = await job(fixture);
    return store.activateResearchIngestionAfterPublication({
      jobId: current.id, projectId: fixture.projectId, corpusId: fixture.corpusId,
      actorId: fixture.actor.id, expectedVersion: current.version,
      objectKey: fixture.prepared.objectKey, objectSha256: fixture.prepared.sha256,
      byteSize: fixture.prepared.byteSize, mediaType: fixture.prepared.mimeType, publish
    });
  }
  async function assertUnparsed(fixture: Fixture) {
    const current = await job(fixture);
    assert.equal(current.attempt, 0);
    assert.equal(current.processedBlocks, 0);
    assert.equal(current.processedChunks, 0);
    assert.equal((await db.select({ id: schema.researchParsedBlocks.id }).from(schema.researchParsedBlocks)
      .where(eq(schema.researchParsedBlocks.ingestionJobId, current.id))).length, 0);
    assert.equal((await db.select({ id: schema.researchSourceChunks.id }).from(schema.researchSourceChunks)
      .where(eq(schema.researchSourceChunks.ingestionJobId, current.id))).length, 0);
  }

  await scenario("pending and malformed rows cannot starve ready or legacy parsing behind the claim limit", async () => {
    const target = await project();
    const blocked: Fixture[] = [];
    for (let index = 0; index < 25; index++) {
      const fixture = await register(target);
      const current = await job(fixture);
      assert.equal(store.researchIngestionPublicationStatus(current.checkpoint), "pending");
      assert.deepEqual((current.checkpoint as Record<string, unknown>).publication, {
        schemaVersion: 1, status: "pending", objectSha256: fixture.prepared.sha256, inputHash: current.inputHash
      });
      assert.equal(await objectStore.exists(fixture.prepared.objectKey), false);
      await db.update(schema.researchIngestionJobs).set({ priority: 100, ...(index % 2 ? {
        checkpoint: { schemaVersion: 1, publication: { schemaVersion: 1, status: "ready" } }
      } : {}) }).where(eq(schema.researchIngestionJobs.id, current.id));
      blocked.push(fixture);
    }
    const ready = await register(target);
    await activate(ready);
    const legacy = await register(target, { legacy: true });
    assert.equal(store.researchIngestionPublicationStatus((await job(legacy)).checkpoint), "legacy");
    const claimed = [];
    for (const owner of ["publication-ready", "publication-legacy"]) {
      const result = await store.claimNextResearchIngestionJob(owner, 60_000);
      assert.ok(result, "Blocked rows ahead of LIMIT 20 must not hide eligible work");
      claimed.push(result.job.id);
    }
    assert.deepEqual(claimed.sort((a, b) => a - b), [ready.registration.job.id, legacy.registration.job.id].sort((a, b) => a - b));
    assert.equal(await store.claimNextResearchIngestionJob("publication-no-pending", 60_000), null);
    for (const fixture of blocked) {
      await assertUnparsed(fixture);
      assert.equal((await job(fixture)).leaseOwner, null);
    }
  });

  await scenario("malformed checkpoints remain invalid across parsing and cannot be activated or claimed", async () => {
    const target = await project();
    const fixture = await register(target);
    const initial = await job(fixture);
    const valid = { schemaVersion: 1, status: "ready", objectSha256: fixture.prepared.sha256, inputHash: initial.inputHash };
    const malformed: unknown[] = [
      [], "checkpoint", 7, { publication: null }, { publication: [] }, { publication: "ready" },
      ...[{ ...valid, schemaVersion: "1" }, { ...valid, schemaVersion: 2 }, { ...valid, status: ["ready"] },
        { ...valid, status: ["pending"] }, { ...valid, status: "unknown" }, { ...valid, inputHash: "bad" },
        { ...valid, objectSha256: "bad" }, { ...valid, objectSha256: "A".repeat(64) },
        { ...valid, inputHash: initial.inputHash.toUpperCase() }]
        .map((publication) => ({ schemaVersion: 1, publication }))
    ];
    for (const checkpoint of malformed) {
      assert.equal(store.researchIngestionPublicationStatus(checkpoint), "invalid");
      assert.equal(store.researchIngestionPublicationStatus(store.parseResearchIngestionCheckpoint(checkpoint)), "invalid",
        "Sanitizing malformed markers must not turn them into legacy work");
      await db.update(schema.researchIngestionJobs).set({ checkpoint }).where(eq(schema.researchIngestionJobs.id, initial.id));
      assert.equal(await store.claimNextResearchIngestionJob("publication-invalid", 60_000), null);
      let publishes = 0;
      await assert.rejects(activate(fixture, async () => { publishes++; return fixture.prepared.publish(); }));
      assert.equal(publishes, 0);
      assert.deepEqual((await job(fixture)).checkpoint, checkpoint, "Rejected activation must preserve persisted invalid input");
    }
    await assertUnparsed(fixture);
    assert.equal(await objectStore.exists(fixture.prepared.objectKey), false);
  });

  await scenario("well-shaped ready markers with another object's SHA are excluded before the claim limit", async () => {
    const target = await project();
    const blocked: Fixture[] = [];
    for (let index = 0; index < 25; index++) {
      const fixture = await register(target);
      const current = await job(fixture);
      const checkpoint = { schemaVersion: 1, publication: {
        schemaVersion: 1, status: "ready", inputHash: current.inputHash, objectSha256: "0".repeat(64)
      } };
      assert.equal(store.researchIngestionPublicationStatus(checkpoint), "ready", "Shape validation alone cannot establish lineage binding");
      await db.update(schema.researchIngestionJobs).set({ priority: 100, checkpoint }).where(eq(schema.researchIngestionJobs.id, current.id));
      blocked.push(fixture);
    }
    const good = await register(target);
    await activate(good);
    const claimed = await store.claimNextResearchIngestionJob("publication-valid-bound-hash", 60_000);
    assert.equal(claimed?.job.id, good.registration.job.id, "A later correctly bound ready job must remain reachable");
    assert.equal(await store.claimNextResearchIngestionJob("publication-no-wrong-hash", 60_000), null);
    for (const fixture of blocked) {
      await assertUnparsed(fixture);
      assert.equal((await job(fixture)).leaseOwner, null);
      assert.equal((await job(fixture)).status, "queued");
    }
  });

  await scenario("a missing-file recovery probe does not invalidate the original publisher version", async () => {
    const fixture = await register(await project());
    const original = fixture.registration.job;
    assert.equal(original.version, 1);
    const now = new Date();
    assert.deepEqual(await store.recoverPendingResearchIngestionPublications({ store: objectStore, limit: 1, now }),
      { scanned: 1, activated: 0, deferred: 1 });
    const probed = await job(fixture);
    assert.equal(probed.version, original.version, "Retry reservation must not spend the HTTP publisher's CAS version");
    assert.equal(probed.checkpointVersion, 0);
    assert.ok(probed.nextAttemptAt && probed.nextAttemptAt > now);
    await assertUnparsed(fixture);
    const activated = await store.activateResearchIngestionAfterPublication({
      jobId: original.id, projectId: fixture.projectId, corpusId: fixture.corpusId, actorId: ownerId,
      expectedVersion: original.version, objectKey: fixture.prepared.objectKey,
      objectSha256: fixture.prepared.sha256, byteSize: fixture.prepared.byteSize,
      mediaType: fixture.prepared.mimeType, publish: fixture.prepared.publish
    });
    assert.equal(activated.version, original.version + 1);
    const ready = await job(fixture);
    assert.equal(store.researchIngestionPublicationStatus(ready.checkpoint), "ready");
    assert.equal(ready.nextAttemptAt, null);
    assert.equal(ready.checkpointVersion, 1);
    assert.equal(await objectStore.exists(fixture.prepared.objectKey), true);
    await assertUnparsed(fixture);
  });

  await scenario("future pending publication does not hide a later due recoverable object", async () => {
    const target = await project();
    const future = await register(target);
    await future.prepared.publish();
    const now = new Date(Math.floor(Date.now() / 1_000) * 1_000);
    const dueAt = new Date(now.getTime() + 60_000);
    const before = await job(future);
    await db.update(schema.researchIngestionJobs).set({ nextAttemptAt: dueAt }).where(eq(schema.researchIngestionJobs.id, before.id));
    const good = await register(target);
    await good.prepared.publish();
    assert.deepEqual(await store.recoverPendingResearchIngestionPublications({ store: objectStore, limit: 1, now }),
      { scanned: 1, activated: 1, deferred: 0 });
    assert.equal(store.researchIngestionPublicationStatus((await job(good)).checkpoint), "ready");
    assert.equal(store.researchIngestionPublicationStatus((await job(future)).checkpoint), "pending");
    assert.equal((await job(future)).version, before.version);
    assert.deepEqual((await job(future)).nextAttemptAt, dueAt);
    assert.deepEqual(await store.recoverPendingResearchIngestionPublications({ store: objectStore, limit: 1, now: dueAt }),
      { scanned: 1, activated: 1, deferred: 0 });
    assert.equal(store.researchIngestionPublicationStatus((await job(future)).checkpoint), "ready");
    await assertUnparsed(good);
    await assertUnparsed(future);
  });

  await scenario("ordinary resume and retry cannot bless pending or malformed publication", async () => {
    const target = await project();
    for (const publication of ["pending", "invalid"] as const) {
      for (const action of ["resume", "retry"] as const) {
        const fixture = await register(target);
        const initial = await job(fixture);
        const checkpoint = publication === "pending" ? initial.checkpoint : { schemaVersion: 1, publication: { status: "ready" } };
        await db.update(schema.researchIngestionJobs).set({ checkpoint, status: action === "resume" ? "paused" : "failed" })
          .where(eq(schema.researchIngestionJobs.id, initial.id));
        await assert.rejects(caller.ingestions[action]({ projectId: target.projectId, ingestionId: initial.id, expectedVersion: initial.version }),
          (error: unknown) => (error as { code?: string }).code === "CONFLICT",
          "Pending or malformed publication must explicitly reject resume/retry, not silently succeed");
        assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), publication);
        assert.equal(await store.claimNextResearchIngestionJob("publication-no-control-bypass", 60_000), null);
        await assertUnparsed(fixture);
      }
    }
  });

  await scenario("publish failure retains the placeholder; same-key and same-content reuploads activate one lineage", async () => {
    const target = await project();
    const fixture = await register(target);
    const failure = new Error("fixture publication unavailable");
    await assert.rejects(activate(fixture, async () => { throw failure; }), (error) => error === failure);
    assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "pending");
    assert.equal(await objectStore.exists(fixture.prepared.objectKey), false);
    const replay = await register(target, { prepared: fixture.prepared, requestKey: fixture.requestKey });
    const reupload = await register(target, { prepared: fixture.prepared });
    assert.equal(replay.registration.job.id, fixture.registration.job.id);
    assert.equal(reupload.registration.job.id, fixture.registration.job.id);
    assert.equal((await db.select().from(schema.researchSourceObjects).where(eq(schema.researchSourceObjects.projectId, target.projectId))).length, 1);
    assert.equal((await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, target.projectId))).length, 1);
    let publishes = 0;
    const result = await activate(reupload, async () => { publishes++; return fixture.prepared.publish(); });
    assert.equal(result.id, fixture.registration.job.id);
    assert.equal(result.status, "queued");
    assert.equal("checkpoint" in result, false, "Activation returns a minimal job, not private lineage/checkpoint contents");
    assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "ready");
    const version = (await job(fixture)).version;
    await activate(replay, async () => { publishes++; throw new Error("Ready replay must not publish"); });
    assert.equal(publishes, 1);
    assert.equal((await job(fixture)).version, version, "Ready replay must not create a second activation");
    await assertUnparsed(fixture);
  });

  await scenario("wrong CAS, object identity, size or media type never reaches publication", async () => {
    const fixture = await register(await project());
    const current = await job(fixture);
    let publishes = 0;
    const input = { jobId: current.id, projectId: fixture.projectId, corpusId: fixture.corpusId, actorId: ownerId,
      expectedVersion: current.version, objectKey: fixture.prepared.objectKey, objectSha256: fixture.prepared.sha256,
      byteSize: fixture.prepared.byteSize, mediaType: fixture.prepared.mimeType,
      publish: async () => { publishes++; return fixture.prepared.publish(); } };
    for (const patch of [{ expectedVersion: current.version + 1 }, { objectSha256: "a".repeat(64) },
      { objectKey: objects.researchObjectKey("b".repeat(64)) }, { byteSize: fixture.prepared.byteSize + 1 }, { mediaType: "text/plain" }]) {
      await assert.rejects(store.activateResearchIngestionAfterPublication({ ...input, ...patch }));
    }
    assert.equal(publishes, 0);
    assert.equal((await job(fixture)).version, current.version);
    assert.equal(await objectStore.exists(fixture.prepared.objectKey), false);
  });

  await scenario("a crash after publish leaves owned bytes and recovery activates without parsing", async () => {
    const fixture = await register(await project());
    const before = await job(fixture);
    const crash = new Error("fixture crash after filesystem publish, before DB commit");
    await assert.rejects(activate(fixture, async () => { await fixture.prepared.publish(); throw crash; }), (error) => error === crash);
    assert.equal(await objectStore.exists(fixture.prepared.objectKey), true);
    assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "pending");
    assert.equal((await job(fixture)).version, before.version, "Failed activation transaction must roll back");
    const restartedStore = new objects.LocalResearchObjectStore(objectStore.rootDirectory);
    const outcome = await store.recoverPendingResearchIngestionPublications({ store: restartedStore, limit: 10, now: new Date() });
    assert.deepEqual(outcome, { scanned: 1, activated: 1, deferred: 0 });
    const recovered = await job(fixture);
    assert.equal(store.researchIngestionPublicationStatus(recovered.checkpoint), "ready");
    assert.equal(recovered.version, before.version + 1, "Only activation advances the business version");
    assert.equal(recovered.checkpointVersion, before.checkpointVersion + 1);
    await assertUnparsed(fixture);
    const claimed = await store.claimNextResearchIngestionJob("publication-after-recovery", 60_000);
    assert.equal(claimed?.job.id, recovered.id);
    assert.equal(claimed?.job.attempt, 1, "Only parsing claims spend parse attempts");
    await store.checkpointResearchIngestion({ jobId: recovered.id, owner: "publication-after-recovery",
      expectedCheckpointVersion: claimed!.job.checkpointVersion, phase: "parse", checkpoint: { schemaVersion: 1, verified: true } });
    assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "ready", "Progress checkpoints retain publication ownership");
  });

  for (const mode of ["registered", "published"] as const) {
    await scenario(`SIGKILL at ${mode} boundary retains ownership for recovery or same-key reupload`, async () => {
      const target = await project();
      const { prepared, bytes, sourcePath } = await prepare();
      const requestKey = randomUUID();
      const child = fork(fileURLToPath(new URL("./fixtures/research-ingestion-publication-child.ts", import.meta.url)), [], {
        execArgv: ["--import", "tsx"], cwd: fileURLToPath(new URL("../", import.meta.url)),
        env: { PATH: process.env.PATH, NODE_ENV: "test", "DATABASE_URL": TEST_DATABASE_URL,
          "JWT_SECRET": randomUUID(), LLM_API_KEY: "", SILICONFLOW_API_KEY: "", DEEPSEEK_API_KEY: "",
          OPENAI_API_KEY: "", CLAUDE_API_KEY: "", CUSTOM_LLM_API_KEY: "", VECTOR_DB_API_KEY: "",
          WEB_SEARCH_API_KEY: "", OPENALEX_API_KEY: "" },
        stdio: ["ignore", "ignore", "ignore", "ipc"]
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      type PublicationMessage = { stage: string; registration: Awaited<ReturnType<typeof store.createOrReuseResearchIngestion>> };
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const boundary = new Promise<PublicationMessage>((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error(`Child did not reach the ${mode} boundary`)), 15_000);
          child.on("message", (message) => {
            const value = message as PublicationMessage;
            if (value.stage === mode) resolve(value);
            if (value.stage === "error") reject(new Error("Publication child failed before the kill boundary"));
          });
          child.once("error", reject);
          child.once("exit", () => reject(new Error("Publication child exited before parent SIGKILL")));
        });
        child.send({ mode, ...target, actorId: ownerId, requestKey, sourcePath, objectRoot: objectStore.rootDirectory });
        const message = await boundary;
        clearTimeout(timeout);
        const fixture: Fixture = { ...target, prepared, actor: owner, requestKey, registration: message.registration };
        if (mode === "published") assert.deepEqual(await objectStore.read(prepared.objectKey), bytes, "Child really published bytes before being killed");
        else assert.equal(await objectStore.exists(prepared.objectKey), false, "Registration must not publish bytes");
        assert.equal(child.kill("SIGKILL"), true);
        const exit = await exited;
        assert.equal(exit.signal, "SIGKILL");
        const persisted = await job(fixture);
        assert.equal(store.researchIngestionPublicationStatus(persisted.checkpoint), "pending");
        assert.equal(persisted.version, message.registration.job.version, "SIGKILL must not commit an activation");
        const { object } = await store.loadResearchIngestionInput(persisted);
        assert.equal(object.storageKey, prepared.objectKey, "The committed lineage owns the content address at either kill boundary");
        await assertUnparsed(fixture);
        const freshStore = new objects.LocalResearchObjectStore(objectStore.rootDirectory);
        const outcome = await store.recoverPendingResearchIngestionPublications({ store: freshStore, limit: 1, now: new Date() });
        if (mode === "registered") {
          assert.deepEqual(outcome, { scanned: 1, activated: 0, deferred: 1 });
          assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "pending");
          assert.equal(await freshStore.exists(prepared.objectKey), false);
          await assertUnparsed(fixture);
          assert.equal(await store.claimNextResearchIngestionJob("publication-killed-before-publish", 60_000), null);
          const replay = await register(target, { prepared, requestKey });
          assert.equal(replay.registration.job.id, persisted.id);
          assert.equal(replay.registration.corpusSourceId, fixture.registration.corpusSourceId);
          await activate(replay);
          assert.equal((await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, target.projectId))).length, 1);
        } else assert.deepEqual(outcome, { scanned: 1, activated: 1, deferred: 0 });
        const recovered = await job(fixture);
        assert.equal(store.researchIngestionPublicationStatus(recovered.checkpoint), "ready");
        assert.equal(recovered.version, persisted.version + 1);
        assert.equal(recovered.checkpointVersion, persisted.checkpointVersion + 1);
        assert.deepEqual(await freshStore.read(prepared.objectKey), bytes);
        await assertUnparsed(fixture);
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
      }
    });
  }

  await scenario("missing or corrupt bytes back off; not-due work is not rescanned and parsing attempts stay zero", async () => {
    class ObservedStore extends objects.LocalResearchObjectStore {
      probes = 0;
      override async read(key: string) { this.probes++; return super.read(key); }
      override async exists(key: string) { this.probes++; return super.exists(key); }
    }
    const observed = new ObservedStore(objectStore.rootDirectory);
    const fixture = await register(await project());
    const now = new Date(Math.floor(Date.now() / 1_000) * 1_000);
    assert.deepEqual(await store.recoverPendingResearchIngestionPublications({ store: observed, now, limit: 1 }),
      { scanned: 1, activated: 0, deferred: 1 });
    const waiting = await job(fixture);
    assert.equal(store.researchIngestionPublicationStatus(waiting.checkpoint), "pending");
    assert.ok(waiting.nextAttemptAt && waiting.nextAttemptAt > now, "Missing bytes require durable publication backoff");
    const probes = observed.probes;
    assert.ok(probes > 0);
    assert.deepEqual(await store.recoverPendingResearchIngestionPublications({ store: observed, now, limit: 1 }),
      { scanned: 0, activated: 0, deferred: 0 });
    assert.equal(observed.probes, probes, "Not-due publication must not be probed repeatedly");
    assert.equal((await job(fixture)).version, waiting.version);
    await fixture.prepared.publish();
    await writeFile(join(objectStore.rootDirectory, fixture.prepared.objectKey), Buffer.alloc(fixture.prepared.byteSize, 0x78));
    const retryAt = new Date(waiting.nextAttemptAt!.getTime() + 1_000);
    assert.deepEqual(await store.recoverPendingResearchIngestionPublications({ store: observed, now: retryAt, limit: 1 }),
      { scanned: 1, activated: 0, deferred: 1 });
    const corrupt = await job(fixture);
    assert.equal(store.researchIngestionPublicationStatus(corrupt.checkpoint), "pending", "Matching size alone must not bless a wrong hash");
    assert.ok(corrupt.nextAttemptAt && corrupt.nextAttemptAt > retryAt);
    await assertUnparsed(fixture);
    assert.equal(await store.claimNextResearchIngestionJob("publication-not-parse-failure", 60_000), null);
  });

  await scenario("concurrent recoverers converge to one ready transition", async () => {
    const fixture = await register(await project());
    await fixture.prepared.publish();
    const before = await job(fixture);
    const now = new Date();
    const outcomes = await Promise.allSettled([1, 2].map(() => store.recoverPendingResearchIngestionPublications({
      store: new objects.LocalResearchObjectStore(objectStore.rootDirectory), limit: 1, now
    })));
    assert.equal(outcomes.every((outcome) => outcome.status === "fulfilled"), true, "Losing recovery CAS is handled, not a worker-loop failure");
    assert.equal(outcomes.reduce((total, outcome) => total + (outcome.status === "fulfilled" ? outcome.value.activated : 0), 0), 1);
    const after = await job(fixture);
    assert.equal(store.researchIngestionPublicationStatus(after.checkpoint), "ready");
    assert.equal(after.version, before.version + 1);
    assert.equal(after.checkpointVersion, before.checkpointVersion + 1);
    await assertUnparsed(fixture);
    await store.recoverPendingResearchIngestionPublications({ store: objectStore, limit: 1, now });
    assert.equal((await job(fixture)).version, after.version);
  });

  await scenario("cross-project shared hash survives failed publication and revocation", async () => {
    const prepared = (await prepare()).prepared;
    const first = await register(await project(), { prepared });
    const second = await register(await project(), { prepared });
    await activate(first);
    const originalBytes = await objectStore.read(prepared.objectKey);
    await assert.rejects(activate(second, async () => {
      const result = await prepared.publish();
      assert.equal(result.created, false);
      throw new Error("fixture failure while reusing another project's hash");
    }), /fixture failure/);
    assert.deepEqual(await objectStore.read(prepared.objectKey), originalBytes);
    assert.equal(store.researchIngestionPublicationStatus((await job(first)).checkpoint), "ready");
    const [source] = await db.select().from(schema.researchCorpusSources).where(eq(schema.researchCorpusSources.id, second.registration.corpusSourceId));
    await caller.sources.revoke({ projectId: second.projectId, corpusSourceId: source!.id, expectedVersion: source!.version,
      scope: "project_object", reason: "Fixture revocation after failed publication" });
    await store.recoverPendingResearchIngestionPublications({ store: objectStore, limit: 10, now: new Date() });
    assert.deepEqual(await objectStore.read(prepared.objectKey), originalBytes);
    assert.equal(store.researchIngestionPublicationStatus((await job(first)).checkpoint), "ready");
    assert.notEqual(store.researchIngestionPublicationStatus((await job(second)).checkpoint), "ready");
    const objectRows = await db.select().from(schema.researchSourceObjects)
      .where(inArray(schema.researchSourceObjects.projectId, [first.projectId, second.projectId]));
    assert.equal(objectRows.length, 2);
    assert.equal(new Set(objectRows.map((row) => row.storageKey)).size, 1);
    assert.equal(objectRows.find((row) => row.projectId === first.projectId)!.revokedAt, null);
  });

  for (const reason of ["cancelled", "cancel-requested", "revoked-source", "revoked-object", "deleted-object",
    "archived-project", "archived-corpus", "removed-writer", "downgraded-writer"] as const) {
    await scenario(`${reason} blocks both direct activation and recovery before publication`, async () => {
      const fixture = await register(await project(), { actor: editor });
      const current = await job(fixture);
      const [source] = await db.select().from(schema.researchCorpusSources).where(eq(schema.researchCorpusSources.id, current.corpusSourceId));
      const now = new Date();
      // Already-published bytes model a previous publisher dying before commit.
      await fixture.prepared.publish();
      if (reason === "cancelled") await caller.ingestions.cancel({ projectId: fixture.projectId, ingestionId: current.id, expectedVersion: current.version });
      if (reason === "cancel-requested") await db.update(schema.researchIngestionJobs).set({ cancelRequestedAt: now }).where(eq(schema.researchIngestionJobs.id, current.id));
      if (reason === "revoked-source") await db.update(schema.researchCorpusSources).set({ status: "revoked", revokedAt: now }).where(eq(schema.researchCorpusSources.id, source!.id));
      if (reason === "revoked-object" || reason === "deleted-object") await db.update(schema.researchSourceObjects)
        .set(reason === "revoked-object" ? { revokedAt: now } : { deletedAt: now }).where(eq(schema.researchSourceObjects.id, source!.objectId));
      if (reason === "archived-project") await db.update(schema.researchProjects).set({ status: "archived", archivedAt: now }).where(eq(schema.researchProjects.id, fixture.projectId));
      if (reason === "archived-corpus") await db.update(schema.researchCorpora).set({ status: "archived", archivedAt: now }).where(eq(schema.researchCorpora.id, fixture.corpusId));
      if (reason === "removed-writer") await db.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, fixture.projectId), eq(schema.projectMembers.userId, editorId)));
      if (reason === "downgraded-writer") await db.update(schema.projectMembers).set({ role: "viewer" }).where(and(eq(schema.projectMembers.projectId, fixture.projectId), eq(schema.projectMembers.userId, editorId)));
      let publishes = 0;
      await assert.rejects(activate(fixture, async () => { publishes++; return fixture.prepared.publish(); }));
      assert.equal(publishes, 0, "Authority and cancellation are checked before the filesystem side effect");
      await store.recoverPendingResearchIngestionPublications({ store: objectStore, limit: 10, now });
      assert.notEqual(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "ready");
      await assertUnparsed(fixture);
      assert.equal(await objectStore.exists(fixture.prepared.objectKey), true, "A denied activation must not unlink a shared hash");
    });
  }

  await scenario("publication callback holds real project, writer, corpus, job and lineage row locks", async () => {
    const fixture = await register(await project(), { actor: editor });
    const current = await job(fixture);
    const [member] = await db.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, fixture.projectId), eq(schema.projectMembers.userId, editorId)));
    const [source] = await db.select().from(schema.researchCorpusSources).where(eq(schema.researchCorpusSources.id, current.corpusSourceId));
    const entered = deferred();
    const release = deferred();
    const publishing = activate(fixture, async () => { entered.resolve(); await release.promise; return fixture.prepared.publish(); });
    // Attach rejection handling before waiting, so an early activation failure cannot strand the test.
    const settled = publishing.then((value) => ({ value }), (error: unknown) => ({ error }));
    const connection = await pool.getConnection();
    let priorTimeout = 50;
    try {
      await Promise.race([entered.promise, publishing.then(() => { throw new Error("Publisher callback was not entered"); })]);
      const [timeoutRows] = await connection.query("SELECT @@SESSION.innodb_lock_wait_timeout AS value");
      priorTimeout = Number((timeoutRows as { value: number }[])[0]!.value);
      await connection.query("SET SESSION innodb_lock_wait_timeout = 1");
      // Each competing mutation is rolled back; timeout proves an actual InnoDB lock, not a mocked .for().
      for (const [table, id, column] of [
        ["research_projects", fixture.projectId, "version"], ["project_members", member!.id, "role"],
        ["research_corpora", fixture.corpusId, "version"], ["research_ingestion_jobs", current.id, "version"],
        ["research_corpus_sources", source!.id, "version"], ["research_source_objects", source!.objectId, "sha256"]
      ] as const) {
        await connection.beginTransaction();
        try {
          await assert.rejects(connection.execute(`UPDATE ${table} SET ${column} = ${column} WHERE id = ?`, [id]),
            (error: unknown) => (error as { code?: string }).code === "ER_LOCK_WAIT_TIMEOUT", `${table} must stay locked while publish runs`);
        } finally { await connection.rollback(); }
      }
    } finally {
      release.resolve();
      await connection.query(`SET SESSION innodb_lock_wait_timeout = ${priorTimeout}`);
      connection.release();
      await settled;
    }
    await publishing;
    assert.equal(store.researchIngestionPublicationStatus((await job(fixture)).checkpoint), "ready");
  });
});
