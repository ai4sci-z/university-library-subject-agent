import { createHash, randomUUID } from "node:crypto";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type Runtime = {
  appRouter: any;
  db: any;
  schema: any;
  drizzle: any;
};

export type ResearchRevisionFixture = Awaited<ReturnType<typeof createResearchRevisionFixture>>;

/**
 * Builds a real, immutable manuscript -> claim -> full-text region -> current parser-head
 * lineage. The helper deliberately does not mock authorization, model configuration, or DB
 * constraints; callers must run it only against the isolated integration database.
 */
export async function createResearchRevisionFixture(input: Runtime & {
  ownerId: number;
  label: string;
  marker: string;
}) {
  const { appRouter, db, schema, ownerId, label, marker } = input;
  const context = {
    user: { id: ownerId, name: `${label}所有者`, role: "user" as const },
    authMethod: "local" as const,
    requestId: `revision-fixture-${marker}-${label}`,
    clientAddressHash: "revision-security-fixture"
  };
  const owner = appRouter.createCaller(context);
  const project = await owner.researchProjects.create({ title: `${label}修订项目-${marker}` });
  const corpus = await owner.researchCorpora.create({ projectId: project.id, name: `${label}证据库` });
  const content = `${label}_FULLTEXT_${marker}：授权全文明确记载样本数量为十二个。`;
  const objectHash = sha256(`${label}:${content}`);
  const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
    publicId: randomUUID(), projectId: project.id, sha256: objectHash, byteSize: Buffer.byteLength(content),
    storageProvider: "local", storageBucket: "test", storageKey: `revision/${marker}/${label}`,
    originalFilename: `${label}.txt`, mediaType: "text/plain", detectedFormat: "text",
    license: "test-authorized", createdBy: ownerId
  });
  const objectId = Number(objectInsert.insertId);
  const [sourceInsert] = await db.insert(schema.researchSources).values({
    projectId: project.id, canonicalType: "upload", canonicalKey: `upload:${objectHash}`,
    title: `${label}授权来源`, sourceType: "text", provider: "private_upload",
    license: "test-authorized", createdBy: ownerId
  });
  const sourceId = Number(sourceInsert.insertId);
  const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
    projectId: project.id, sourceId, objectId, contentHash: objectHash, snapshotType: "fulltext",
    provider: "private_upload", license: "test-authorized", rawPayload: { fixture: label },
    retrievedAt: new Date(), parserVersion: "revision-security-v1"
  });
  const snapshotId = Number(snapshotInsert.insertId);
  const [parserInsert] = await db.insert(schema.researchParserVersions).values({
    publicId: randomUUID(), projectId: project.id, parserName: "revision-security", parserVersion: "v1",
    artifactDigest: sha256("revision-security-parser"), configHash: sha256("revision-security-config"),
    supportedFormats: ["text/plain"], status: "active", createdBy: ownerId
  });
  const parserVersionId = Number(parserInsert.insertId);
  const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
    publicId: randomUUID(), projectId: project.id, corpusId: corpus.id, sourceId, snapshotId, objectId,
    status: "ready", version: 1, createdBy: ownerId
  });
  const corpusSourceId = Number(corpusSourceInsert.insertId);
  const [ingestionInsert] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId: project.id, corpusId: corpus.id, corpusSourceId, snapshotId,
    parserVersionId, status: "completed", phase: "finalize", requestKey: randomUUID(),
    inputHash: sha256(`${label}:ingestion`), completedAt: new Date(), createdBy: ownerId
  });
  const ingestionJobId = Number(ingestionInsert.insertId);
  await db.insert(schema.researchCorpusSourceHeads).values({
    projectId: project.id, corpusSourceId, snapshotId, ingestionJobId, generation: 1, activatedAt: new Date()
  });
  const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(), projectId: project.id, corpusSourceId, snapshotId, ingestionJobId,
    parserVersionId, chunkKey: sha256(`${label}:chunk`), ordinal: 0, strategy: "fixture",
    strategyVersion: "v1", startOffset: 0, endOffset: content.length, pageStart: 1, pageEnd: 1,
    sectionPath: [label, "样本"], tokenCount: 32, content, contentHash: sha256(content), status: "active"
  });
  const chunkId = Number(chunkInsert.insertId);

  const createdManuscript = await owner.researchManuscripts.create({
    projectId: project.id, title: `${label}论文`, firstHeading: "引言"
  });
  const initial = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: createdManuscript.id });
  if (!initial) throw new Error("fixture manuscript missing");
  await owner.researchManuscripts.commitRevision({
    projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: initial.version,
    baseRevisionId: initial.currentRevision.id, idempotencyKey: randomUUID(), changeSummary: "建立安全测试基线",
    sections: [{ sectionKey: initial.sections[0].sectionKey, heading: "引言", level: 1, content: "样本数量为十个。" }]
  });
  const manuscript = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: createdManuscript.id });
  if (!manuscript) throw new Error("fixture manuscript revision missing");
  const claim = await owner.researchClaims.create({
    projectId: project.id, manuscriptId: manuscript.id, revisionId: manuscript.currentRevision.id,
    sectionId: manuscript.sections[0].id, claimText: "样本数量需要依据全文证据复核"
  });
  const attached = await owner.researchClaims.attachChunkEvidence({
    projectId: project.id, claimId: claim.id, chunkId, supportType: "supports"
  });

  return {
    owner, project, corpusId: corpus.id, corpusSourceId, sourceId, snapshotId, objectId,
    parserVersionId, ingestionJobId, chunkId, sourceContent: content,
    manuscriptId: manuscript.id, manuscriptVersion: manuscript.version,
    revisionId: manuscript.currentRevision.id, revisionHash: manuscript.currentRevision.contentHash,
    sectionId: manuscript.sections[0].id, sectionKey: manuscript.sections[0].sectionKey,
    sectionContent: manuscript.sections[0].content, sectionHash: manuscript.sections[0].contentHash,
    claimId: claim.id, evidenceId: attached.id, evidenceKey: attached.evidenceKey,
    regionPublicId: attached.regionPublicId
  };
}

export async function cleanupResearchRevisionFixtures(input: Runtime & {
  projectIds: number[];
  userIds: number[];
}) {
  const { db, schema, drizzle, projectIds, userIds } = input;
  if (projectIds.length) {
    const jobs = await db.select({ id: schema.researchRevisionJobs.id }).from(schema.researchRevisionJobs)
      .where(drizzle.inArray(schema.researchRevisionJobs.projectId, projectIds));
    const jobIds = jobs.map((row: { id: number }) => row.id);
    if (jobIds.length) {
      // Keep both terminal/output and lease shape checks valid while severing the proposal FK.
      await db.update(schema.researchRevisionJobs).set({
        status: "cancelled", phase: "finalize", outputProposalId: null, completedAt: new Date(),
        leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, nextAttemptAt: null
      })
        .where(drizzle.inArray(schema.researchRevisionJobs.id, jobIds));
      await db.delete(schema.researchRevisionPatchDecisions).where(drizzle.inArray(schema.researchRevisionPatchDecisions.jobId, jobIds));
      await db.delete(schema.researchRevisionFindings).where(drizzle.inArray(schema.researchRevisionFindings.jobId, jobIds));
      await db.delete(schema.researchRevisionPatchEvidence).where(drizzle.inArray(schema.researchRevisionPatchEvidence.jobId, jobIds));
      await db.delete(schema.researchRevisionPatchItems).where(drizzle.inArray(schema.researchRevisionPatchItems.jobId, jobIds));
      await db.delete(schema.researchRevisionPatchSets).where(drizzle.inArray(schema.researchRevisionPatchSets.jobId, jobIds));
      await db.delete(schema.researchRevisionJobs).where(drizzle.inArray(schema.researchRevisionJobs.id, jobIds));
    }
    const proposals = await db.select({ id: schema.manuscriptProposals.id }).from(schema.manuscriptProposals)
      .where(drizzle.inArray(schema.manuscriptProposals.projectId, projectIds));
    const proposalIds = proposals.map((row: { id: number }) => row.id);
    if (proposalIds.length) {
      await db.delete(schema.manuscriptProposalSections).where(drizzle.inArray(schema.manuscriptProposalSections.proposalId, proposalIds));
      await db.delete(schema.manuscriptProposals).where(drizzle.inArray(schema.manuscriptProposals.id, proposalIds));
    }
    await db.delete(schema.claimEvidence).where(drizzle.inArray(schema.claimEvidence.projectId, projectIds));
    await db.delete(schema.evidenceRegions).where(drizzle.inArray(schema.evidenceRegions.projectId, projectIds));
    await db.delete(schema.researchClaims).where(drizzle.inArray(schema.researchClaims.projectId, projectIds));
    const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
      .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
    const manuscriptIds = manuscripts.map((row: { id: number }) => row.id);
    if (manuscriptIds.length) {
      await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
      await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
      await db.update(schema.manuscriptRevisions).set({ parentRevisionId: null })
        .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds));
      await db.delete(schema.manuscriptRevisions).where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds));
      await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
    }
    await db.delete(schema.researchChunkEmbeddings).where(drizzle.inArray(schema.researchChunkEmbeddings.projectId, projectIds));
    await db.delete(schema.researchSourceChunks).where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
    await db.delete(schema.researchCorpusSourceHeads).where(drizzle.inArray(schema.researchCorpusSourceHeads.projectId, projectIds));
    await db.update(schema.researchParsedBlocks).set({ parentBlockId: null }).where(drizzle.inArray(schema.researchParsedBlocks.projectId, projectIds));
    await db.delete(schema.researchParsedBlocks).where(drizzle.inArray(schema.researchParsedBlocks.projectId, projectIds));
    await db.delete(schema.researchIngestionJobs).where(drizzle.inArray(schema.researchIngestionJobs.projectId, projectIds));
    await db.delete(schema.researchCorpusSources).where(drizzle.inArray(schema.researchCorpusSources.projectId, projectIds));
    await db.delete(schema.sourceSnapshots).where(drizzle.inArray(schema.sourceSnapshots.projectId, projectIds));
    await db.delete(schema.researchSources).where(drizzle.inArray(schema.researchSources.projectId, projectIds));
    await db.delete(schema.researchSourceObjects).where(drizzle.inArray(schema.researchSourceObjects.projectId, projectIds));
    await db.delete(schema.researchParserVersions).where(drizzle.inArray(schema.researchParserVersions.projectId, projectIds));
    await db.delete(schema.researchCorpora).where(drizzle.inArray(schema.researchCorpora.projectId, projectIds));
    await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
    await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
  }
  if (userIds.length) {
    await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
  }
}
