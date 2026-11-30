import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { expect } from "@playwright/test";
import { exportEnvironmentEnabled, exportEnvironmentReason, removeExportAccounts,
  type ExportAccount, type ExportDatabase } from "./export-loop";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export async function createResearchSearchAccount({ db, schema }: ExportDatabase): Promise<ExportAccount> {
  expect(exportEnvironmentEnabled, exportEnvironmentReason).toBe(true);
  const username = `index-ui-${randomUUID()}`;
  const password = randomBytes(24).toString("base64url");
  const salt = randomBytes(16).toString("hex");
  const email = `${username}@example.invalid`;
  return db.transaction(async (tx) => {
    const [user] = await tx.insert(schema.users).values({ name: "Index UI", email, role: "user" });
    const id = Number(user.insertId);
    await tx.insert(schema.localUsers).values({ userId: id, username, displayName: "Index UI", email,
      role: "user", status: "active", emailVerifiedAt: new Date(), sessionVersion: 1,
      passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}` });
    return { id, username, password, role: "user" };
  });
}

// Seed only the dedicated 3307 database. These synthetic parsed rows test the real
// search API/UI contract; file parsing and embedding quality have separate suites.
export async function createResearchSearchFixture({ db, schema }: ExportDatabase) {
  expect(exportEnvironmentEnabled, exportEnvironmentReason).toBe(true);
  return db.transaction(async (tx) => {
    const marker = `search-ui-${randomUUID()}`;
    const password = randomBytes(24).toString("base64url");
    const salt = randomBytes(16).toString("hex");
    const email = `${marker}@example.invalid`;
    const [user] = await tx.insert(schema.users).values({ name: "Search UI", email, role: "user" });
    const ownerId = Number(user.insertId);
    const account: ExportAccount = { id: ownerId, username: marker, password, role: "user" };
    await tx.insert(schema.localUsers).values({ userId: ownerId, username: marker, displayName: "Search UI",
      email, role: "user", status: "active", emailVerifiedAt: new Date(), sessionVersion: 1,
      passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}` });
    const [project] = await tx.insert(schema.researchProjects).values({ ownerId, title: "检索来源验收" });
    const projectId = Number(project.insertId);
    await tx.insert(schema.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
    const [corpus] = await tx.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId,
      name: "当前检索范围", createdBy: ownerId });
    const corpusId = Number(corpus.insertId);
    const [empty] = await tx.insert(schema.researchCorpora).values({ publicId: randomUUID(), projectId,
      name: "空语料库", createdBy: ownerId });
    const emptyCorpusId = Number(empty.insertId);
    const query = `SearchToken${randomBytes(6).toString("hex")}`;
    const title = `长标题_${"UnbrokenAcademicSourceTitle".repeat(9)}`;
    const filename = `${"ResearchCorpusFile".repeat(9)}.md`;
    const section = `长章节_${"SectionWithoutSpaces".repeat(8)}`;
    const content = `${query} 可复核的全文来源。${"VeryLongUnbrokenExcerpt".repeat(16)}`;
    const contentHash = hash(content);
    const [object] = await tx.insert(schema.researchSourceObjects).values({
      publicId: randomUUID(), projectId, sha256: contentHash, byteSize: Buffer.byteLength(content),
      storageProvider: "local", storageBucket: "synthetic-search-ui", storageKey: `sha256/${contentHash.slice(0, 2)}/${contentHash}`,
      originalFilename: filename, mediaType: "text/markdown", detectedFormat: "markdown", createdBy: ownerId
    });
    const objectId = Number(object.insertId);
    const [source] = await tx.insert(schema.researchSources).values({ projectId, canonicalType: "upload",
      canonicalKey: `upload:${contentHash}`, title, sourceType: "text", provider: "private_upload", createdBy: ownerId });
    const sourceId = Number(source.insertId);
    const [snapshot] = await tx.insert(schema.sourceSnapshots).values({ projectId, sourceId, objectId,
      contentHash, snapshotType: "fulltext", provider: "private_upload", rawPayload: { synthetic: true },
      retrievedAt: new Date(), parserVersion: "search-ui-v1" });
    const snapshotId = Number(snapshot.insertId);
    const [parser] = await tx.insert(schema.researchParserVersions).values({ publicId: randomUUID(), projectId,
      parserName: "search-ui", parserVersion: "v1", artifactDigest: hash("search-ui-v1"),
      configHash: hash("search-ui"), supportedFormats: ["text/markdown"], createdBy: ownerId });
    const parserVersionId = Number(parser.insertId);
    const [corpusSource] = await tx.insert(schema.researchCorpusSources).values({ publicId: randomUUID(),
      projectId, corpusId, sourceId, snapshotId, objectId, status: "ready", createdBy: ownerId });
    const corpusSourceId = Number(corpusSource.insertId);
    const [ingestion] = await tx.insert(schema.researchIngestionJobs).values({ publicId: randomUUID(),
      projectId, corpusId, corpusSourceId, snapshotId, parserVersionId, requestKey: randomUUID(),
      inputHash: hash(`${marker}:ingestion`), status: "completed", phase: "finalize", completedAt: new Date(),
      processedChunks: 1, createdBy: ownerId });
    const ingestionJobId = Number(ingestion.insertId);
    await tx.insert(schema.researchCorpusSourceHeads).values({ projectId, corpusSourceId, snapshotId,
      ingestionJobId, generation: 1, activatedAt: new Date() });
    const [chunk] = await tx.insert(schema.researchSourceChunks).values({ publicId: randomUUID(), projectId,
      corpusSourceId, snapshotId, ingestionJobId, parserVersionId, chunkKey: hash(`${marker}:chunk`), ordinal: 0,
      strategy: "synthetic-search-ui", strategyVersion: "v1", sectionPath: [section], pageStart: 2, pageEnd: 3,
      startOffset: 0, endOffset: content.length, content, contentHash });
    const chunkId = Number(chunk.insertId);
    const [manuscript] = await tx.insert(schema.researchManuscripts).values({ projectId,
      title: "检索来源文稿", createdBy: ownerId });
    const manuscriptId = Number(manuscript.insertId);
    const [revision] = await tx.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId,
      revisionNo: 1, contentHash: hash(""), idempotencyKey: randomUUID(), createdBy: ownerId });
    const revisionId = Number(revision.insertId);
    const [manuscriptSection] = await tx.insert(schema.manuscriptSections).values({ projectId, manuscriptId,
      revisionId, sectionKey: "intro", heading: "引言", content: "", contentHash: hash("") });
    await tx.update(schema.researchManuscripts).set({ currentRevisionId: revisionId })
      .where(eq(schema.researchManuscripts.id, manuscriptId));
    await tx.insert(schema.researchClaims).values({ projectId, manuscriptId, revisionId,
      sectionId: Number(manuscriptSection.insertId), claimText: "检索结果应保留来源定位。",
      claimHash: hash(`${marker}:claim`), createdBy: ownerId });
    return { account, projectId, corpusId, emptyCorpusId, query, title, filename, section, content,
      snapshotId, chunkId, marker };
  });
}

export async function removeResearchSearchFixture(database: ExportDatabase,
  fixture: { projectId: number; account: ExportAccount }) {
  expect(exportEnvironmentEnabled, exportEnvironmentReason).toBe(true);
  const { db, schema } = database;
  const { projectId, account } = fixture;
  const objects = await db.select({ key: schema.researchSourceObjects.storageKey }).from(schema.researchSourceObjects)
    .where(eq(schema.researchSourceObjects.projectId, projectId));
  await db.transaction(async (tx) => {
    await tx.delete(schema.claimEvidence).where(eq(schema.claimEvidence.projectId, projectId));
    await tx.delete(schema.evidenceRegions).where(eq(schema.evidenceRegions.projectId, projectId));
    await tx.delete(schema.researchClaims).where(eq(schema.researchClaims.projectId, projectId));
    await tx.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(eq(schema.researchManuscripts.projectId, projectId));
    await tx.delete(schema.manuscriptSections).where(eq(schema.manuscriptSections.projectId, projectId));
    await tx.delete(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.projectId, projectId));
    await tx.delete(schema.researchManuscripts).where(eq(schema.researchManuscripts.projectId, projectId));
    await tx.delete(schema.researchChunkEmbeddings).where(eq(schema.researchChunkEmbeddings.projectId, projectId));
    await tx.delete(schema.researchIndexJobs).where(eq(schema.researchIndexJobs.projectId, projectId));
    await tx.delete(schema.researchCorpusSourceHeads).where(eq(schema.researchCorpusSourceHeads.projectId, projectId));
    await tx.delete(schema.researchSourceChunks).where(eq(schema.researchSourceChunks.projectId, projectId));
    await tx.update(schema.researchParsedBlocks).set({ parentBlockId: null }).where(eq(schema.researchParsedBlocks.projectId, projectId));
    await tx.delete(schema.researchParsedBlocks).where(eq(schema.researchParsedBlocks.projectId, projectId));
    await tx.delete(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, projectId));
    await tx.delete(schema.researchCorpusSources).where(eq(schema.researchCorpusSources.projectId, projectId));
    await tx.delete(schema.sourceSnapshots).where(eq(schema.sourceSnapshots.projectId, projectId));
    await tx.delete(schema.researchSources).where(eq(schema.researchSources.projectId, projectId));
    await tx.delete(schema.researchSourceObjects).where(eq(schema.researchSourceObjects.projectId, projectId));
    await tx.delete(schema.researchParserVersions).where(eq(schema.researchParserVersions.projectId, projectId));
    await tx.delete(schema.researchCorpora).where(eq(schema.researchCorpora.projectId, projectId));
    await tx.delete(schema.projectMembers).where(eq(schema.projectMembers.projectId, projectId));
    await tx.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId));
  });
  if (process.env.RESEARCH_OBJECT_STORE_DIR === "/tmp/subject-agent-index-objects") {
    for (const object of objects) {
      if (!/^sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(object.key)) continue;
      const references = await db.select({ id: schema.researchSourceObjects.id }).from(schema.researchSourceObjects)
        .where(eq(schema.researchSourceObjects.storageKey, object.key)).limit(1);
      if (!references.length) await unlink(resolve(process.env.RESEARCH_OBJECT_STORE_DIR, object.key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  await removeExportAccounts(database, [account]);
  expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
    .where(eq(schema.researchProjects.id, projectId))).toEqual([]);
}
