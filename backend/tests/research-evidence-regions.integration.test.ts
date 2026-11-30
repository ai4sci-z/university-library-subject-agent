import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { TRPCError } from "@trpc/server";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("全文 chunk 证据区域可追溯、跨项目隔离且撤权后不泄露正文", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "全文证据集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const ownerAId = 990_101;
  const editorAId = 990_102;
  const viewerAId = 990_103;
  const ownerBId = 990_104;
  const userIds = [ownerAId, editorAId, viewerAId, ownerBId];
  const projectIds: number[] = [];
  const context = (id: number, name: string) => ({
    user: { id, name, role: "user" as const },
    authMethod: "local" as const,
    requestId: `${marker}-${id}`,
    clientAddressHash: "research-evidence-test"
  });
  const ownerA = appRouter.createCaller(context(ownerAId, "证据所有者 A"));
  const editorA = appRouter.createCaller(context(editorAId, "证据编辑者 A"));
  const viewerA = appRouter.createCaller(context(viewerAId, "证据查看者 A"));
  const ownerB = appRouter.createCaller(context(ownerBId, "证据所有者 B"));

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.claimEvidence).where(drizzle.inArray(schema.claimEvidence.projectId, projectIds));
        await db.delete(schema.evidenceRegions).where(drizzle.inArray(schema.evidenceRegions.projectId, projectIds));
        await db.delete(schema.researchClaims).where(drizzle.inArray(schema.researchClaims.projectId, projectIds));
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        const manuscriptIds = manuscripts.map((item) => item.id);
        if (manuscriptIds.length) {
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          await db.delete(schema.manuscriptRevisions).where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds));
          await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
        await db.delete(schema.researchChunkEmbeddings).where(drizzle.inArray(schema.researchChunkEmbeddings.projectId, projectIds));
        await db.delete(schema.researchSourceChunks).where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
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
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    } finally {
      await removeResearchTestUsers(userIds);
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  const projectA = await ownerA.researchProjects.create({ title: `全文证据 A-${marker}` });
  const projectB = await ownerB.researchProjects.create({ title: `全文证据 B-${marker}` });
  projectIds.push(projectA.id, projectB.id);
  await db.insert(schema.projectMembers).values([
    { projectId: projectA.id, userId: editorAId, role: "editor" },
    { projectId: projectA.id, userId: viewerAId, role: "viewer" }
  ]);

  async function seedLineage(projectId: number, caller: typeof ownerA, label: string) {
    const corpus = await caller.researchCorpora.create({ projectId, name: `${label} 语料库` });
    const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
      publicId: randomUUID(), projectId, sha256: sha256(`${label}-object`), byteSize: 256,
      storageProvider: "local", storageBucket: "test", storageKey: `test/${marker}/${label}`,
      originalFilename: `${label}.md`, mediaType: "text/markdown", detectedFormat: "markdown",
      license: "test-authorized", createdBy: caller === ownerA ? ownerAId : ownerBId
    });
    const objectId = Number(objectInsert.insertId);
    const [sourceInsert] = await db.insert(schema.researchSources).values({
      projectId, canonicalType: "object_sha256", canonicalKey: sha256(`${label}-source`),
      title: `${label} 原始文献`, sourceType: "document", provider: "private_upload",
      license: "test-authorized", createdBy: caller === ownerA ? ownerAId : ownerBId
    });
    const sourceId = Number(sourceInsert.insertId);
    const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
      projectId, sourceId, objectId, contentHash: sha256(`${label}-snapshot`), snapshotType: "fulltext",
      provider: "private_upload", license: "test-authorized", rawPayload: { fixture: true },
      retrievedAt: new Date(), parserVersion: "evidence-test-parser@1"
    });
    const snapshotId = Number(snapshotInsert.insertId);
    const [parserInsert] = await db.insert(schema.researchParserVersions).values({
      publicId: randomUUID(), projectId, parserName: "evidence-test-parser", parserVersion: "1",
      artifactDigest: sha256("evidence-test-parser"), configHash: sha256("evidence-test-config"),
      supportedFormats: ["markdown"], status: "active", createdBy: caller === ownerA ? ownerAId : ownerBId
    });
    const parserVersionId = Number(parserInsert.insertId);
    const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
      publicId: randomUUID(), projectId, corpusId: corpus.id, sourceId, snapshotId, objectId,
      status: "ready", version: 1, createdBy: caller === ownerA ? ownerAId : ownerBId
    });
    const corpusSourceId = Number(corpusSourceInsert.insertId);
    const [jobInsert] = await db.insert(schema.researchIngestionJobs).values({
      publicId: randomUUID(), projectId, corpusId: corpus.id, corpusSourceId, snapshotId, parserVersionId,
      status: "completed", phase: "finalize", requestKey: sha256(`${label}-request`),
      inputHash: sha256(`${label}-input`), completedAt: new Date(), createdBy: caller === ownerA ? ownerAId : ownerBId
    });
    const ingestionJobId = Number(jobInsert.insertId);
    const content = `${label}_CHUNK_SECRET_${marker}：这是只能从真实已完成全文分片派生的可复核证据。`;
    const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
      publicId: randomUUID(), projectId, corpusSourceId, snapshotId, ingestionJobId, parserVersionId,
      chunkKey: sha256(`${label}-chunk-key`), ordinal: 0, strategy: "paragraph", strategyVersion: "1",
      startOffset: 0, endOffset: content.length, pageStart: 1, pageEnd: 1,
      sectionPath: ["研究结论"], tokenCount: 32, content, contentHash: sha256(content), status: "active"
    });
    return { corpus, corpusSourceId, snapshotId, chunkId: Number(chunkInsert.insertId), content };
  }

  const lineageA = await seedLineage(projectA.id, ownerA, "A");
  const lineageB = await seedLineage(projectB.id, ownerB, "B");
  const [metadataSourceInsert] = await db.insert(schema.researchSources).values({
    projectId: projectA.id, canonicalType: "doi", canonicalKey: `10.0000/${marker}`,
    title: "独立元数据来源", sourceType: "article", provider: "crossref", createdBy: ownerAId
  });
  const [metadataSnapshotInsert] = await db.insert(schema.sourceSnapshots).values({
    projectId: projectA.id, sourceId: Number(metadataSourceInsert.insertId),
    contentHash: sha256(`${marker}-metadata`), snapshotType: "metadata", provider: "crossref",
    rawPayload: { title: "独立元数据来源" }, retrievedAt: new Date(), parserVersion: "crossref-metadata@1"
  });
  const metadataSnapshotId = Number(metadataSnapshotInsert.insertId);
  const manuscriptA = await ownerA.researchManuscripts.create({ projectId: projectA.id, title: "A 文稿", firstHeading: "引言" });
  const manuscriptB = await ownerB.researchManuscripts.create({ projectId: projectB.id, title: "B 文稿", firstHeading: "引言" });
  const viewA = await ownerA.researchManuscripts.byId({ projectId: projectA.id, manuscriptId: manuscriptA.id });
  const viewB = await ownerB.researchManuscripts.byId({ projectId: projectB.id, manuscriptId: manuscriptB.id });
  assert.ok(viewA && viewB);
  const claimA = await ownerA.researchClaims.create({
    projectId: projectA.id, manuscriptId: manuscriptA.id, revisionId: viewA.currentRevision.id,
    sectionId: viewA.sections[0]!.id, claimText: "A 文稿的事实主张"
  });
  const claimB = await ownerB.researchClaims.create({
    projectId: projectB.id, manuscriptId: manuscriptB.id, revisionId: viewB.currentRevision.id,
    sectionId: viewB.sections[0]!.id, claimText: "B 文稿的事实主张"
  });

  await assert.rejects(ownerA.researchClaims.attachEvidence({
    projectId: projectA.id, claimId: claimA.id, sourceSnapshotId: lineageA.snapshotId,
    evidenceKind: "fulltext", supportType: "supports", locator: "客户端伪造页码", excerpt: "客户端伪造摘录"
  }), /必须从已解析的真实文献分片关联/);

  const linked = await editorA.researchClaims.attachChunkEvidence({
    projectId: projectA.id, claimId: claimA.id, chunkId: lineageA.chunkId, supportType: "supports"
  });
  const replay = await editorA.researchClaims.attachChunkEvidence({
    projectId: projectA.id, claimId: claimA.id, chunkId: lineageA.chunkId, supportType: "supports"
  });
  assert.equal(replay.id, linked.id);
  assert.equal(replay.created, false);
  assert.equal(linked.claimStatus, "supported");

  const listed = await viewerA.researchClaims.list({ projectId: projectA.id, manuscriptId: manuscriptA.id });
  assert.equal(listed.items[0]!.status, "supported");
  assert.equal(listed.items[0]!.evidence[0]!.availability, "available");
  assert.equal(listed.items[0]!.evidence[0]!.evidenceKind, "fulltext");
  assert.equal(listed.items[0]!.evidence[0]!.excerpt, null, "列表不得复制或泄露全文正文");
  assert.equal(JSON.stringify(listed).includes(lineageA.content), false);
  assert.equal(JSON.stringify(listed).includes(lineageB.content), false);
  assert.equal(Object.hasOwn(listed.items[0]!, "createdBy"), false);
  assert.equal(Object.hasOwn(listed.items[0]!, "claimHash"), false);

  const opened = await viewerA.researchClaims.evidenceById({ projectId: projectA.id, evidenceId: linked.id });
  assert.equal(opened.availability, "available");
  assert.equal(opened.content, lineageA.content);
  assert.equal(opened.contentHash, sha256(lineageA.content));
  assert.match(opened.locator, /p\. 1/);
  assert.match(opened.locator, /研究结论/);

  await assert.rejects(viewerA.researchClaims.attachChunkEvidence({
    projectId: projectA.id, claimId: claimA.id, chunkId: lineageA.chunkId, supportType: "context"
  }), (error: unknown) => error instanceof TRPCError && error.code === "FORBIDDEN");

  const snapshotCounts = async () => ({
    regions: Number((await db.select({ count: drizzle.count() }).from(schema.evidenceRegions)
      .where(drizzle.inArray(schema.evidenceRegions.projectId, projectIds)))[0]!.count),
    evidence: Number((await db.select({ count: drizzle.count() }).from(schema.claimEvidence)
      .where(drizzle.inArray(schema.claimEvidence.projectId, projectIds)))[0]!.count),
    audits: Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs)
      .where(drizzle.inArray(schema.auditLogs.actorId, userIds)))[0]!.count)
  });
  const beforeAttacks = await snapshotCounts();
  await assert.rejects(ownerA.researchClaims.attachChunkEvidence({
    projectId: projectA.id, claimId: claimA.id, chunkId: lineageB.chunkId, supportType: "supports"
  }), (error: unknown) => error instanceof TRPCError && error.code === "NOT_FOUND");
  await assert.rejects(ownerA.researchClaims.attachChunkEvidence({
    projectId: projectA.id, claimId: claimB.id, chunkId: lineageA.chunkId, supportType: "supports"
  }), (error: unknown) => error instanceof TRPCError && error.code === "NOT_FOUND");
  await assert.rejects(ownerB.researchClaims.evidenceById({ projectId: projectB.id, evidenceId: linked.id }),
    (error: unknown) => error instanceof TRPCError && error.code === "NOT_FOUND");
  assert.deepEqual(await snapshotCounts(), beforeAttacks, "跨项目逐 ID 置换不得产生业务或审计副作用");

  const contradicted = await ownerA.researchClaims.attachChunkEvidence({
    projectId: projectA.id, claimId: claimA.id, chunkId: lineageA.chunkId, supportType: "contradicts"
  });
  assert.equal(contradicted.claimStatus, "contested");

  await assert.rejects(db.insert(schema.claimEvidence).values({
    projectId: projectA.id, claimId: claimA.id, sourceSnapshotId: lineageA.snapshotId,
    evidenceRegionId: null, evidenceKey: sha256("illegal-fulltext-without-region"), evidenceKind: "fulltext",
    supportType: "supports", locator: "illegal", createdBy: ownerAId
  }), (error: unknown) => /check constraint/i.test(String((error as { cause?: unknown }).cause ?? error)),
  "数据库层必须拒绝没有 region 的伪全文证据");

  const [regionBeforeRevoke] = await db.select().from(schema.evidenceRegions)
    .where(drizzle.eq(schema.evidenceRegions.publicId, linked.regionPublicId));
  assert.ok(regionBeforeRevoke?.originChunkId);
  await ownerA.researchCorpora.sources.revoke({
    projectId: projectA.id, corpusSourceId: lineageA.corpusSourceId, expectedVersion: 1,
    scope: "corpus", reason: "全文证据撤权回归测试"
  });
  const [regionAfterRevoke] = await db.select().from(schema.evidenceRegions)
    .where(drizzle.eq(schema.evidenceRegions.publicId, linked.regionPublicId));
  assert.ok(regionAfterRevoke, "撤权后必须保留不可变证据区域台账");
  assert.equal(regionAfterRevoke.originProjectId, null);
  assert.equal(regionAfterRevoke.originCorpusSourceId, null);
  assert.equal(regionAfterRevoke.originSnapshotId, null);
  assert.equal(regionAfterRevoke.originIngestionJobId, null);
  assert.equal(regionAfterRevoke.originChunkId, null);
  assert.equal((await db.select().from(schema.claimEvidence).where(drizzle.eq(schema.claimEvidence.claimId, claimA.id))).length, 2,
    "撤权不能删除 claim 与历史证据关系");

  const afterRevoke = await viewerA.researchClaims.list({ projectId: projectA.id, manuscriptId: manuscriptA.id });
  assert.equal(afterRevoke.items[0]!.status, "unsupported", "撤权后必须只按仍可用证据重算主张状态");
  assert.ok(afterRevoke.items[0]!.evidence.every((item) => item.availability === "revoked"));
  assert.equal(JSON.stringify(afterRevoke).includes(lineageA.content), false);
  const unavailable = await viewerA.researchClaims.evidenceById({ projectId: projectA.id, evidenceId: linked.id });
  assert.equal(unavailable.availability, "revoked");
  assert.equal(unavailable.content, null, "撤权后回看接口不得返回缓存正文");
  assert.equal(JSON.stringify(unavailable).includes(lineageA.content), false);

  const metadataSupport = await editorA.researchClaims.attachEvidence({
    projectId: projectA.id, claimId: claimA.id, sourceSnapshotId: metadataSnapshotId,
    evidenceKind: "metadata", supportType: "supports", locator: "Crossref:title"
  });
  assert.equal(metadataSupport.claimStatus, "supported",
    "新增可用证据重算状态时不得让已撤权的全文 contradiction 继续污染结果");

  const audits = await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
  assert.equal(JSON.stringify(audits).includes("CHUNK_SECRET"), false, "审计记录不得保存全文或摘录");
});
