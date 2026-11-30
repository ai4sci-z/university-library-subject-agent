import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";
import type { ResearchEmbeddingConfig } from "../../src/lib/research-embedding.ts";
import type { SessionUser } from "../../src/trpc.ts";

export const INDEX_TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const indexTestConfig: ResearchEmbeddingConfig = {
  provider: "openai-compatible", baseUrl: "https://index-protocol.invalid/v1",
  apiKey: "index-fixture-not-a-real-key", model: "private-test-model", modelVersion: "fixture-v1",
  batchSize: 2, timeoutMs: 5_000, maxAttempts: 1
};

// These vectors exercise transport/persistence only, never semantic model quality.
export function indexProtocolResponse(init?: RequestInit, vector = [1, 0.25, 0.5]) {
  const body = JSON.parse(String(init?.body)) as { input: string[]; model: string };
  assert.ok(Array.isArray(body.input) && body.input.length > 0);
  assert.ok(body.input.every((value) => typeof value === "string" && value.length > 0));
  return Response.json({ data: body.input.map((_, index) => ({ index, embedding: vector })) });
}

export function heldIndexFetch(response: (init?: RequestInit) => Response = indexProtocolResponse) {
  let announce!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetcher: typeof fetch = async (_url, init) => {
    announce();
    await gate;
    return response(init);
  };
  return {
    fetch: fetcher,
    release,
    async waitUntilDispatched() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([started, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("index worker never dispatched embedding request")), 5_000);
        })]);
      } finally { clearTimeout(timer); }
    }
  };
}

export async function createResearchIndexFixture(t: Pick<TestContext, "after">, contents = ["index chunk one", "index chunk two", "index chunk three"]) {
  assert.equal(process.env.DATABASE_URL, INDEX_TEST_DATABASE_URL, "index fixtures may only mutate isolated MySQL 3307");
  const marker = `index-${randomUUID()}`;
  const actorIds: number[] = [];
  let projectId: number | undefined;
  t.after(async () => {
    if (projectId !== undefined) {
      const jobs = await db.select({ id: schema.researchIndexJobs.id }).from(schema.researchIndexJobs)
        .where(eq(schema.researchIndexJobs.projectId, projectId));
      if (jobs.length) await db.delete(schema.auditLogs).where(and(
        eq(schema.auditLogs.targetType, "research_index"), inArray(schema.auditLogs.targetId, jobs.map((job) => String(job.id)))
      ));
      await db.delete(schema.researchIndexJobs).where(eq(schema.researchIndexJobs.projectId, projectId));
      await db.delete(schema.researchChunkEmbeddings).where(eq(schema.researchChunkEmbeddings.projectId, projectId));
      await db.delete(schema.researchSourceChunks).where(eq(schema.researchSourceChunks.projectId, projectId));
      await db.delete(schema.researchCorpusSourceHeads).where(eq(schema.researchCorpusSourceHeads.projectId, projectId));
      await db.delete(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, projectId));
      await db.delete(schema.researchCorpusSources).where(eq(schema.researchCorpusSources.projectId, projectId));
      await db.delete(schema.sourceSnapshots).where(eq(schema.sourceSnapshots.projectId, projectId));
      await db.delete(schema.researchParserVersions).where(eq(schema.researchParserVersions.projectId, projectId));
      await db.delete(schema.researchCorpora).where(eq(schema.researchCorpora.projectId, projectId));
      await db.delete(schema.researchSourceObjects).where(eq(schema.researchSourceObjects.projectId, projectId));
      await db.delete(schema.researchSources).where(eq(schema.researchSources.projectId, projectId));
      await db.delete(schema.projectMembers).where(eq(schema.projectMembers.projectId, projectId));
      await db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId));
      assert.deepEqual(await db.select({ id: schema.researchIndexJobs.id }).from(schema.researchIndexJobs)
        .where(eq(schema.researchIndexJobs.projectId, projectId)), [], "fixture must remove its durable jobs");
    }
    if (actorIds.length) {
      await db.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, actorIds));
      await db.delete(schema.localUsers).where(inArray(schema.localUsers.userId, actorIds));
      await db.delete(schema.users).where(inArray(schema.users.id, actorIds));
    }
  });

  async function actor(label: string): Promise<SessionUser> {
    const email = `${marker}-${label}@example.invalid`;
    const [inserted] = await db.insert(schema.users).values({ name: label, email, role: "user" });
    const id = Number(inserted.insertId);
    actorIds.push(id);
    await db.insert(schema.localUsers).values({
      userId: id, username: `${marker}-${label}`, displayName: label, email,
      passwordHash: "not-a-login-password-hash", status: "active"
    });
    return { id, name: label, role: "user" };
  }
  const owner = await actor("owner");
  const editor = await actor("editor");
  const viewer = await actor("viewer");
  const outsider = await actor("outsider");
  const [project] = await db.insert(schema.researchProjects).values({ ownerId: owner.id, title: marker });
  projectId = Number(project.insertId);
  const scopeProjectId = projectId;
  await db.insert(schema.projectMembers).values([
    { projectId, userId: owner.id, role: "owner" },
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" }
  ]);
  const [corpus] = await db.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId, name: marker, createdBy: owner.id });
  const corpusId = Number(corpus.insertId);
  const [parser] = await db.insert(schema.researchParserVersions).values({
    publicId: randomUUID(), projectId, parserName: "index-fixture", parserVersion: "v1",
    artifactDigest: sha256(marker), configHash: sha256("index-fixture-v1"), supportedFormats: ["text/plain"], createdBy: owner.id
  });
  const parserVersionId = Number(parser.insertId);

  async function addSource(sourceContents: string[]) {
    const sourceMarker = randomUUID();
    const hash = sha256(`${sourceMarker}:${sourceContents.join("\n")}`);
    const [object] = await db.insert(schema.researchSourceObjects).values({
      publicId: randomUUID(), projectId: scopeProjectId, sha256: hash, byteSize: Buffer.byteLength(sourceContents.join("\n")),
      storageProvider: "local", storageBucket: "index-test", storageKey: `private-index/${marker}/${hash}`,
      originalFilename: `${sourceMarker}.txt`, mediaType: "text/plain", detectedFormat: "text", createdBy: owner.id
    });
    const objectId = Number(object.insertId);
    const [source] = await db.insert(schema.researchSources).values({
      projectId: scopeProjectId, canonicalType: "upload", canonicalKey: `upload:${hash}`, title: "Index fixture source",
      sourceType: "text", provider: "private_upload", createdBy: owner.id
    });
    const sourceId = Number(source.insertId);
    const [snapshot] = await db.insert(schema.sourceSnapshots).values({
      projectId: scopeProjectId, sourceId, objectId, contentHash: hash, snapshotType: "fulltext", provider: "private_upload",
      rawPayload: { fixture: marker }, retrievedAt: new Date(), parserVersion: "index-fixture-v1"
    });
    const snapshotId = Number(snapshot.insertId);
    const [corpusSource] = await db.insert(schema.researchCorpusSources).values({
      publicId: randomUUID(), projectId: scopeProjectId, corpusId, sourceId, snapshotId, objectId, status: "ready", createdBy: owner.id
    });
    const corpusSourceId = Number(corpusSource.insertId);
    const jobInput = { projectId: scopeProjectId, corpusId, corpusSourceId, snapshotId, parserVersionId, createdBy: owner.id };
    async function generation(texts: string[]) {
      const [ingestion] = await db.insert(schema.researchIngestionJobs).values({
        ...jobInput, publicId: randomUUID(), requestKey: randomUUID(), inputHash: sha256(randomUUID()),
        status: "completed", phase: "finalize", completedAt: new Date()
      });
      const ingestionJobId = Number(ingestion.insertId);
      const chunkIds: number[] = [];
      for (const [ordinal, content] of texts.entries()) {
        const [chunk] = await db.insert(schema.researchSourceChunks).values({
          publicId: randomUUID(), ...jobInput, ingestionJobId, chunkKey: sha256(`${ingestionJobId}:${ordinal}`),
          ordinal, strategy: "index-fixture", strategyVersion: "v1", sectionPath: ["Fixture"], content,
          contentHash: sha256(content), status: "active"
        });
        chunkIds.push(Number(chunk.insertId));
      }
      return { ingestionJobId, chunkIds };
    }
    const first = await generation(sourceContents);
    await db.insert(schema.researchCorpusSourceHeads).values({
      projectId: scopeProjectId, corpusSourceId, snapshotId, ingestionJobId: first.ingestionJobId, generation: 1, activatedAt: new Date()
    });
    return {
      ...first, objectId, sourceId, snapshotId, corpusSourceId,
      async replaceHead(texts = ["replacement generation"]) {
        const replacement = await generation(texts);
        await db.update(schema.researchCorpusSourceHeads).set({
          ingestionJobId: replacement.ingestionJobId, generation: 2, activatedAt: new Date()
        }).where(and(eq(schema.researchCorpusSourceHeads.projectId, scopeProjectId), eq(schema.researchCorpusSourceHeads.corpusSourceId, corpusSourceId)));
        return replacement;
      }
    };
  }
  const source = await addSource(contents);
  return {
    marker, projectId, corpusId, parserVersionId, owner, editor, viewer, outsider, source, addSource,
    scope: { projectId, corpusId },
    async embeddings() {
      return db.select().from(schema.researchChunkEmbeddings).where(eq(schema.researchChunkEmbeddings.projectId, scopeProjectId));
    },
    async jobs() {
      return db.select().from(schema.researchIndexJobs).where(eq(schema.researchIndexJobs.projectId, scopeProjectId));
    }
  };
}
