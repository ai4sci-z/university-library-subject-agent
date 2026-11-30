import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("摘要 tRPC 对象授权、严格输入、当前代正文与转换零副作用", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "研究摘要集成测试只能运行在隔离库");
  const oldModel = process.env.RESEARCH_SUMMARY_MODEL_ID;
  const oldMode = process.env.RESEARCH_SUMMARY_MODE;
  const oldPolicy = process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY;
  process.env.RESEARCH_SUMMARY_MODEL_ID = "deepseek-v4-flash";
  process.env.RESEARCH_SUMMARY_MODE = "model";
  process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY = "require_confirmation";
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);

  const marker = randomUUID();
  const ownerId = 988_101;
  const editorId = 988_102;
  const reviewerId = 988_103;
  const viewerId = 988_104;
  const outsiderId = 988_105;
  const adminId = 988_106;
  const userIds = [ownerId, editorId, reviewerId, viewerId, outsiderId, adminId];
  const projectIds: number[] = [];
  const caller = (id: number, name: string, role: "user" | "admin" = "user") => appRouter.createCaller({
    user: { id, name, role },
    authMethod: "local" as const,
    requestId: `${marker}-${id}`,
    clientAddressHash: "research-summary-test"
  });
  const owner = caller(ownerId, "摘要所有者");
  const editor = caller(editorId, "摘要编辑者");
  const reviewer = caller(reviewerId, "摘要审阅者");
  const viewer = caller(viewerId, "摘要查看者");
  const outsider = caller(outsiderId, "项目外用户");
  const outsideAdmin = caller(adminId, "项目外管理员", "admin");

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
        await db.delete(schema.researchContextPacketItems).where(drizzle.inArray(schema.researchContextPacketItems.projectId, projectIds));
        await db.delete(schema.researchSummaryEvidenceAnchors).where(drizzle.inArray(schema.researchSummaryEvidenceAnchors.projectId, projectIds));
        await db.delete(schema.researchSummaryInputs).where(drizzle.inArray(schema.researchSummaryInputs.projectId, projectIds));
        await db.delete(schema.researchSummaryNodes).where(drizzle.inArray(schema.researchSummaryNodes.projectId, projectIds));
        await db.delete(schema.researchSummaryJobs).where(drizzle.inArray(schema.researchSummaryJobs.projectId, projectIds));
        await db.delete(schema.researchCorpusSourceHeads).where(drizzle.inArray(schema.researchCorpusSourceHeads.projectId, projectIds));
        await db.delete(schema.researchSourceChunks).where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
        await db.delete(schema.researchIngestionJobs).where(drizzle.inArray(schema.researchIngestionJobs.projectId, projectIds));
        await db.delete(schema.researchCorpusSources).where(drizzle.inArray(schema.researchCorpusSources.projectId, projectIds));
        await db.delete(schema.sourceSnapshots).where(drizzle.inArray(schema.sourceSnapshots.projectId, projectIds));
        await db.delete(schema.researchParserVersions).where(drizzle.inArray(schema.researchParserVersions.projectId, projectIds));
        await db.delete(schema.researchCorpora).where(drizzle.inArray(schema.researchCorpora.projectId, projectIds));
        await db.delete(schema.researchSourceObjects).where(drizzle.inArray(schema.researchSourceObjects.projectId, projectIds));
        await db.delete(schema.researchSources).where(drizzle.inArray(schema.researchSources.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
    } finally {
      await removeResearchTestUsers(userIds);
      if (oldModel === undefined) delete process.env.RESEARCH_SUMMARY_MODEL_ID;
      else process.env.RESEARCH_SUMMARY_MODEL_ID = oldModel;
      if (oldMode === undefined) delete process.env.RESEARCH_SUMMARY_MODE;
      else process.env.RESEARCH_SUMMARY_MODE = oldMode;
      if (oldPolicy === undefined) delete process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY;
      else process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY = oldPolicy;
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));

  async function fixture(label: string, createdBy: number) {
    const [projectInsert] = await db.insert(schema.researchProjects).values({ ownerId: createdBy, title: `${label}-${marker}` });
    const projectId = Number(projectInsert.insertId);
    projectIds.push(projectId);
    await db.insert(schema.projectMembers).values({ projectId, userId: createdBy, role: "owner" });
    const [corpusInsert] = await db.insert(schema.researchCorpora).values({
      publicId: randomUUID(), projectId, name: `${label}语料`, createdBy
    });
    const corpusId = Number(corpusInsert.insertId);
    const content = `${label}项目私有原文。可核验结论只属于当前解析代。`;
    const objectHash = sha256(`${label}:${content}`);
    const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
      publicId: randomUUID(), projectId, sha256: objectHash, byteSize: Buffer.byteLength(content),
      storageProvider: "local", storageBucket: "test", storageKey: `summary/${objectHash}`,
      originalFilename: `${label}.txt`, mediaType: "text/plain", detectedFormat: "text", createdBy
    });
    const objectId = Number(objectInsert.insertId);
    const [sourceInsert] = await db.insert(schema.researchSources).values({
      projectId, canonicalType: "upload", canonicalKey: `upload:${objectHash}`,
      title: `${label}来源`, sourceType: "text", provider: "private_upload", createdBy
    });
    const sourceId = Number(sourceInsert.insertId);
    const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
      projectId, sourceId, objectId, contentHash: objectHash, snapshotType: "fulltext",
      provider: "private_upload", rawPayload: { fixture: label }, retrievedAt: new Date(), parserVersion: "summary-v1"
    });
    const snapshotId = Number(snapshotInsert.insertId);
    const [parserInsert] = await db.insert(schema.researchParserVersions).values({
      publicId: randomUUID(), projectId, parserName: "summary-fixture", parserVersion: "v1",
      artifactDigest: "fixture", configHash: sha256("summary-fixture"), supportedFormats: ["text/plain"], createdBy
    });
    const parserVersionId = Number(parserInsert.insertId);
    const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
      publicId: randomUUID(), projectId, corpusId, sourceId, snapshotId, objectId, status: "ready", createdBy
    });
    const corpusSourceId = Number(corpusSourceInsert.insertId);
    const [ingestionInsert] = await db.insert(schema.researchIngestionJobs).values({
      publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
      requestKey: randomUUID(), inputHash: sha256(`${label}:ingestion`), status: "completed", phase: "finalize",
      completedAt: new Date(), createdBy
    });
    const ingestionJobId = Number(ingestionInsert.insertId);
    await db.insert(schema.researchCorpusSourceHeads).values({
      projectId, corpusSourceId, snapshotId, ingestionJobId, generation: 1, activatedAt: new Date()
    });
    const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
      publicId: randomUUID(), projectId, corpusSourceId, snapshotId, ingestionJobId, parserVersionId,
      chunkKey: sha256(`${label}:chunk`), ordinal: 0, strategy: "fixture", strategyVersion: "v1",
      pageStart: 7, pageEnd: 7, sectionPath: [label, "证据"], content, contentHash: sha256(content), status: "active"
    });
    return {
      projectId, corpusId, corpusSourceId, snapshotId, parserVersionId, ingestionJobId,
      chunkId: Number(chunkInsert.insertId), content
    };
  }

  const a = await fixture("甲", ownerId);
  const b = await fixture("乙", outsiderId);
  await db.insert(schema.projectMembers).values([
    { projectId: a.projectId, userId: editorId, role: "editor" },
    { projectId: a.projectId, userId: reviewerId, role: "reviewer" },
    { projectId: a.projectId, userId: viewerId, role: "viewer" }
  ]);

  const created = await owner.researchSummaries.create({
    projectId: a.projectId,
    corpusSourceId: a.corpusSourceId,
    requestKey: `summary-${marker}`,
    confirmExternalProcessing: true
  });
  const bCreated = await outsider.researchSummaries.create({
    projectId: b.projectId,
    corpusSourceId: b.corpusSourceId,
    requestKey: `summary-b-${marker}`,
    confirmExternalProcessing: true
  });
  assert.equal(created.item.status, "queued");
  assert.deepEqual(Object.keys(created.item).sort(), [
    "completedAt", "corpusSourceId", "createdAt", "phase", "projectId", "publicId",
    "startedAt", "status", "updatedAt", "version"
  ]);
  const initialCount = (await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.projectId, a.projectId))).length;

  await assert.rejects(
    (owner.researchSummaries.create as unknown as (input: unknown) => Promise<unknown>)({
      projectId: a.projectId,
      corpusSourceId: a.corpusSourceId,
      requestKey: `mass-${marker}`,
      confirmExternalProcessing: true,
      model: "attacker-model",
      baseUrl: "https://attacker.invalid",
      apiKey: "attacker-key"
    }),
    /Unrecognized key/
  );
  for (const readOnlyCaller of [reviewer, viewer]) {
    await assert.rejects(readOnlyCaller.researchSummaries.create({
      projectId: a.projectId,
      corpusSourceId: a.corpusSourceId,
      requestKey: `denied-${randomUUID()}`,
      confirmExternalProcessing: true
    }), /当前项目角色无权执行此操作/);
  }
  for (const outsideCaller of [outsider, outsideAdmin]) {
    await assert.rejects(outsideCaller.researchSummaries.create({
      projectId: a.projectId,
      corpusSourceId: a.corpusSourceId,
      requestKey: `outside-${randomUUID()}`,
      confirmExternalProcessing: true
    }), /科研项目不存在/);
  }
  await assert.rejects(owner.researchSummaries.create({
    projectId: a.projectId,
    corpusSourceId: b.corpusSourceId,
    requestKey: `cross-source-${marker}`,
    confirmExternalProcessing: true
  }), /摘要任务不存在/);
  assert.equal((await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.projectId, a.projectId))).length, initialCount,
  "mass assignment 与拒绝请求必须保持零数据库副作用");

  assert.equal((await reviewer.researchSummaries.list({ projectId: a.projectId })).items.length, 1);
  assert.equal((await viewer.researchSummaries.bySource({ projectId: a.projectId, corpusSourceId: b.corpusSourceId })).items.length, 0,
    "跨项目 corpusSourceId 置换不得返回 B 项目摘要");
  await assert.rejects(
    viewer.researchSummaries.byId({ projectId: a.projectId, summaryJobId: bCreated.item.publicId }),
    /摘要任务不存在/
  );
  for (const outsideCaller of [outsider, outsideAdmin]) {
    await assert.rejects(outsideCaller.researchSummaries.list({ projectId: a.projectId }), /科研项目不存在/);
  }

  const [job] = await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.publicId, created.item.publicId));
  assert.ok(job);
  await db.update(schema.researchSummaryJobs).set({ status: "completed", phase: "finalize", completedAt: new Date() })
    .where(drizzle.eq(schema.researchSummaryJobs.id, job.id));
  const summaryText = "甲项目当前代摘要，仅授权成员可见。";
  const documentRootPublicId = randomUUID();
  const [nodeInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: documentRootPublicId, projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "document", nodeKey: sha256("document-node"), ordinal: 0, sectionPath: ["全文"],
    inputHash: sha256("document-input"), outputHash: sha256(summaryText), summaryText,
    status: "ready", coverage: "1.00000", qualityMetrics: { evidence: true }, inputTokenCount: 50, outputTokenCount: 20
  });
  const summaryNodeId = Number(nodeInsert.insertId);
  const chunkNodePublicId = randomUUID();
  const sectionNodePublicId = randomUUID();
  const sectionRootPublicId = randomUUID();
  const documentLeafPublicId = randomUUID();
  const [chunkNodeInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: chunkNodePublicId, projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "chunk", nodeKey: sha256("chunk-node"), ordinal: 0, sectionPath: ["甲", "证据"],
    inputHash: sha256("chunk-node-input"), outputHash: sha256("甲项目分片摘要"), summaryText: "甲项目分片摘要",
    status: "ready", coverage: "1.00000", qualityMetrics: { evidence: true }, inputTokenCount: 30, outputTokenCount: 8
  });
  const chunkNodeId = Number(chunkNodeInsert.insertId);
  const [sectionNodeInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: sectionNodePublicId, projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "section", nodeKey: sha256("section-node"), ordinal: 0, sectionPath: ["甲"],
    inputHash: sha256("section-node-input"), outputHash: sha256("甲项目章节摘要"), summaryText: "甲项目章节摘要",
    status: "ready", coverage: "1.00000", qualityMetrics: { evidence: true }, inputTokenCount: 40, outputTokenCount: 10
  });
  const sectionNodeId = Number(sectionNodeInsert.insertId);
  const [sectionRootInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: sectionRootPublicId, projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "section", nodeKey: sha256("section-root-node"), ordinal: 1, sectionPath: ["甲"],
    inputHash: sha256("section-root-input"), outputHash: sha256("甲项目章节归并摘要"), summaryText: "甲项目章节归并摘要",
    status: "ready", coverage: "1.00000", qualityMetrics: { evidence: true }, inputTokenCount: 45, outputTokenCount: 11
  });
  const sectionRootId = Number(sectionRootInsert.insertId);
  const documentLeafText = "甲项目文档分组摘要";
  const [documentLeafInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: documentLeafPublicId, projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "document", nodeKey: sha256("document-leaf-node"), ordinal: 1, sectionPath: ["全文"],
    inputHash: sha256("document-leaf-input"), outputHash: sha256(documentLeafText), summaryText: documentLeafText,
    status: "ready", coverage: "1.00000", qualityMetrics: { evidence: true }, inputTokenCount: 48, outputTokenCount: 12
  });
  const documentLeafId = Number(documentLeafInsert.insertId);
  await db.insert(schema.researchSummaryInputs).values([
    {
      projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
      ingestionJobId: a.ingestionJobId, summaryNodeId: chunkNodeId, ordinal: 0,
      inputKind: "chunk", inputChunkId: a.chunkId, inputHash: sha256("chunk-node-source-input")
    },
    {
      projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
      ingestionJobId: a.ingestionJobId, summaryNodeId: sectionNodeId, ordinal: 0,
      inputKind: "summary", childSummaryNodeId: chunkNodeId, inputHash: sha256("section-child-input")
    },
    {
      projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
      ingestionJobId: a.ingestionJobId, summaryNodeId: sectionRootId, ordinal: 0,
      inputKind: "summary", childSummaryNodeId: sectionNodeId, inputHash: sha256("section-root-child-input")
    },
    {
      projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
      ingestionJobId: a.ingestionJobId, summaryNodeId: documentLeafId, ordinal: 0,
      inputKind: "summary", childSummaryNodeId: sectionRootId, inputHash: sha256("document-leaf-child-input")
    },
    {
      projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
      ingestionJobId: a.ingestionJobId, summaryNodeId, ordinal: 0,
      inputKind: "summary", childSummaryNodeId: documentLeafId, inputHash: sha256("document-root-child-input")
    }
  ]);
  const quote = "可核验结论只属于当前解析代";
  const quoteStart = a.content.indexOf(quote);
  await db.insert(schema.researchSummaryEvidenceAnchors).values([
    chunkNodeId, sectionNodeId, sectionRootId, documentLeafId, summaryNodeId
  ].map((nodeId) => ({
    projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
    ingestionJobId: a.ingestionJobId, summaryNodeId: nodeId, chunkId: a.chunkId,
    anchorKey: sha256(`anchor-${nodeId}`), ordinal: 0, quoteStart, quoteEnd: quoteStart + quote.length,
    quoteHash: sha256(quote), claimHint: "当前解析代"
  })));

  const readable = await viewer.researchSummaries.byId({ projectId: a.projectId, summaryJobId: created.item.publicId });
  assert.equal(readable.summary?.documents[0]?.summaryText, summaryText);
  assert.equal(readable.summary?.documents[0]?.anchors[0]?.quote, quote);
  assert.deepEqual(readable.summary?.documents[0]?.anchors[0]?.locator, {
    pageStart: 7, pageEnd: 7, sectionPath: ["甲", "证据"]
  });
  assert.deepEqual(readable.summary?.nodes.map((node) => node.level), ["chunk", "section", "section", "document", "document"]);
  assert.deepEqual(readable.summary?.nodes.find((node) => node.level === "section")?.childNodePublicIds, [chunkNodePublicId]);
  assert.deepEqual(readable.summary?.nodes.find((node) => node.publicId === sectionRootPublicId)?.childNodePublicIds, [sectionNodePublicId]);
  assert.deepEqual(readable.summary?.nodes.find((node) => node.publicId === documentLeafPublicId)?.childNodePublicIds,
    [sectionRootPublicId]);
  assert.deepEqual(readable.summary?.documents.find((node) => node.publicId === documentRootPublicId)?.childNodePublicIds,
    [documentLeafPublicId]);
  assert.equal(readable.summary?.nodes.every((node) => node.modelAlias === "deepseek-v4-flash"), true);
  assert.equal(readable.summary?.nodes.every((node) => /^[a-f0-9]{64}$/.test(node.outputHash!)), true);
  const serialized = JSON.stringify(readable);
  assert.doesNotMatch(serialized, /requestKey|inputHash|checkpoint|leaseOwner|errorMessage|attacker-key/);

  await db.insert(schema.researchSummaryInputs).values({
    projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
    ingestionJobId: a.ingestionJobId, summaryNodeId: sectionNodeId, ordinal: 1,
    inputKind: "summary", childSummaryNodeId: sectionRootId, inputHash: sha256("cycle-input")
  });
  assert.equal((await viewer.researchSummaries.byId({
    projectId: a.projectId, summaryJobId: created.item.publicId
  })).summary, null, "同层归并图出现环时必须整树 fail-closed");
  await db.delete(schema.researchSummaryInputs).where(drizzle.and(
    drizzle.eq(schema.researchSummaryInputs.summaryNodeId, sectionNodeId),
    drizzle.eq(schema.researchSummaryInputs.ordinal, 1)
  ));
  await db.delete(schema.researchSummaryInputs).where(drizzle.and(
    drizzle.eq(schema.researchSummaryInputs.summaryNodeId, documentLeafId),
    drizzle.eq(schema.researchSummaryInputs.ordinal, 0)
  ));
  assert.equal((await viewer.researchSummaries.byId({
    projectId: a.projectId, summaryJobId: created.item.publicId
  })).summary, null, "非 document 孤儿根节点必须整树 fail-closed");
  await db.insert(schema.researchSummaryInputs).values({
    projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
    ingestionJobId: a.ingestionJobId, summaryNodeId: documentLeafId, ordinal: 0,
    inputKind: "summary", childSummaryNodeId: sectionRootId, inputHash: sha256("document-leaf-child-input")
  });

  const overflowChunkCount = 1_000;
  const overflowNodes = Array.from({ length: overflowChunkCount }, (_, index) => ({
    publicId: randomUUID(), projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "chunk" as const, nodeKey: sha256(`overflow-chunk-${index}`), ordinal: index + 10,
    sectionPath: ["大文献", String(index)], inputHash: sha256(`overflow-input-${index}`),
    outputHash: sha256(`overflow-output-${index}`), summaryText: `不得在降级 DTO 中返回的分片 ${index}`,
    status: "ready", coverage: "1.00000", qualityMetrics: { overflow: true },
    inputTokenCount: 1, outputTokenCount: 1
  }));
  const overflowIds: number[] = [];
  for (let offset = 0; offset < overflowNodes.length; offset += 100) {
    const batch = overflowNodes.slice(offset, offset + 100);
    const [inserted] = await db.insert(schema.researchSummaryNodes).values(batch);
    const firstId = Number(inserted.insertId);
    for (let index = 0; index < batch.length; index += 1) overflowIds.push(firstId + index);
  }
  for (let offset = 0; offset < overflowIds.length; offset += 100) {
    await db.insert(schema.researchSummaryInputs).values(overflowIds.slice(offset, offset + 100).map((childId, index) => ({
      projectId: a.projectId, corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId,
      ingestionJobId: a.ingestionJobId, summaryNodeId: sectionNodeId, ordinal: offset + index + 1,
      inputKind: "summary" as const, childSummaryNodeId: childId,
      inputHash: sha256(`overflow-edge-${offset + index}`)
    })));
  }
  const largeReadable = await viewer.researchSummaries.byId({
    projectId: a.projectId, summaryJobId: created.item.publicId
  });
  assert.equal(largeReadable.summary?.nodesTruncated, true);
  assert.equal(largeReadable.summary?.totalNodeCount, overflowChunkCount + 5);
  assert.equal(largeReadable.summary?.nodes.some((node) => node.level === "chunk"), false,
    "超大文献只返回可验证的 section/document 上层树");
  assert.ok(JSON.stringify(largeReadable.summary).length < 100_000, "降级 DTO 正文和锚点必须有界");
  assert.doesNotMatch(JSON.stringify(largeReadable.summary), /不得在降级 DTO 中返回的分片/);

  const [buildingInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: randomUUID(), projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: job.id,
    level: "section", nodeKey: sha256("half-tree"), ordinal: 1, inputHash: sha256("half-tree-input"), status: "building"
  });
  const halfTreeId = Number(buildingInsert.insertId);
  assert.equal((await viewer.researchSummaries.byId({
    projectId: a.projectId, summaryJobId: created.item.publicId
  })).summary, null, "半树存在时不得返回任何摘要正文");
  await db.delete(schema.researchSummaryNodes).where(drizzle.eq(schema.researchSummaryNodes.id, halfTreeId));

  const [replacementInsert] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId: a.projectId, corpusId: a.corpusId,
    corpusSourceId: a.corpusSourceId, snapshotId: a.snapshotId, parserVersionId: a.parserVersionId,
    requestKey: randomUUID(), inputHash: sha256("replacement-head"), status: "completed", phase: "finalize",
    completedAt: new Date(), createdBy: ownerId
  });
  const replacementIngestionJobId = Number(replacementInsert.insertId);
  await db.update(schema.researchCorpusSourceHeads).set({
    ingestionJobId: replacementIngestionJobId,
    generation: drizzle.sql`${schema.researchCorpusSourceHeads.generation} + 1`,
    activatedAt: new Date()
  }).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, a.projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, a.corpusSourceId)
  ));
  assert.equal((await reviewer.researchSummaries.byId({
    projectId: a.projectId, summaryJobId: created.item.publicId
  })).summary, null, "旧解析代即使节点仍为 ready 也不得返回正文");
  await db.update(schema.researchCorpusSourceHeads).set({
    ingestionJobId: a.ingestionJobId,
    generation: drizzle.sql`${schema.researchCorpusSourceHeads.generation} + 1`,
    activatedAt: new Date()
  }).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, a.projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, a.corpusSourceId)
  ));

  await db.delete(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, a.projectId), drizzle.eq(schema.projectMembers.userId, viewerId)
  ));
  await assert.rejects(viewer.researchSummaries.byId({
    projectId: a.projectId, summaryJobId: created.item.publicId
  }), /科研项目不存在/);

  const transitionBase = {
    projectId: a.projectId, corpusId: a.corpusId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, parserVersionId: a.parserVersionId,
    modelAlias: "deepseek-v4-flash", modelMode: "model", promptVersion: "test",
    schemaContractVersion: "test", skillVersion: "test", createdBy: ownerId,
    checkpoint: {
      schemaVersion: 1,
      externalApproval: {
        policy: "require_confirmation", confirmationVersion: "test", confirmedBy: ownerId,
        confirmedAt: new Date().toISOString(), modelAlias: "deepseek-v4-flash"
      }
    }
  } as const;
  const cancelledPublicId = randomUUID();
  const [cancelInsert] = await db.insert(schema.researchSummaryJobs).values({
    ...transitionBase, publicId: cancelledPublicId, requestKey: `cancel-${marker}`,
    inputHash: sha256("cancel-input"), status: "queued"
  });
  const cancelJobId = Number(cancelInsert.insertId);
  const [cancelNodeInsert] = await db.insert(schema.researchSummaryNodes).values({
    publicId: randomUUID(), projectId: a.projectId, corpusSourceId: a.corpusSourceId,
    snapshotId: a.snapshotId, ingestionJobId: a.ingestionJobId, summaryJobId: cancelJobId,
    level: "chunk", nodeKey: sha256("cancel-building"), ordinal: 0,
    inputHash: sha256("cancel-building-input"), status: "building"
  });
  const cancelNodeId = Number(cancelNodeInsert.insertId);
  await assert.rejects(editor.researchSummaries.cancel({
    projectId: a.projectId, summaryJobId: bCreated.item.publicId, expectedVersion: bCreated.item.version
  }), /摘要任务不存在/);
  assert.equal((await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.publicId, bCreated.item.publicId)))[0]?.status, "queued",
  "跨项目 summaryJobId 置换不得改变 B 项目状态");
  await assert.rejects(outsideAdmin.researchSummaries.cancel({
    projectId: a.projectId, summaryJobId: cancelledPublicId, expectedVersion: 1
  }), /科研项目不存在/);
  await assert.rejects(reviewer.researchSummaries.cancel({
    projectId: a.projectId, summaryJobId: cancelledPublicId, expectedVersion: 1
  }), /当前项目角色无权执行此操作/);
  assert.equal((await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.id, cancelJobId)))[0]?.status, "queued");
  assert.equal((await editor.researchSummaries.cancel({
    projectId: a.projectId, summaryJobId: cancelledPublicId, expectedVersion: 1
  })).item.status, "cancelled");
  assert.equal((await db.select().from(schema.researchSummaryNodes)
    .where(drizzle.eq(schema.researchSummaryNodes.id, cancelNodeId))).length, 0);

  const retryPublicId = randomUUID();
  const [retryInsert] = await db.insert(schema.researchSummaryJobs).values({
    ...transitionBase, publicId: retryPublicId, requestKey: `retry-${marker}`,
    inputHash: sha256("retry-input"), status: "failed", errorCode: "server_error", errorMessage: "private raw error"
  });
  const retryJobId = Number(retryInsert.insertId);
  await assert.rejects(reviewer.researchSummaries.retry({
    projectId: a.projectId, summaryJobId: retryPublicId, expectedVersion: 1,
    confirmExternalProcessing: true
  }), /当前项目角色无权执行此操作/);
  await assert.rejects(
    (owner.researchSummaries.retry as unknown as (input: unknown) => Promise<unknown>)({
      projectId: a.projectId, summaryJobId: retryPublicId, expectedVersion: 1
    }),
    /Invalid literal value|Invalid input|expected true/i,
    "重新外发前必须再次显式确认"
  );
  assert.equal((await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.id, retryJobId)))[0]?.status, "failed",
  "缺少重试确认的拒绝必须零副作用");
  const retried = await owner.researchSummaries.retry({
    projectId: a.projectId, summaryJobId: retryPublicId, expectedVersion: 1,
    confirmExternalProcessing: true
  });
  assert.equal(retried.item.status, "queued");
  const retryAudits = await db.select().from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, ownerId),
    drizzle.eq(schema.auditLogs.action, "research_summary.disclose_retry"),
    drizzle.eq(schema.auditLogs.targetId, retryPublicId)
  ));
  assert.equal(retryAudits.length, 1, "成功 retry 只写一次脱敏披露审计");
  assert.doesNotMatch(JSON.stringify(retryAudits[0]?.afterValue), /private raw error|prompt|api.?key|raw.*body/i);
  assert.equal(JSON.stringify(retried).includes("private raw error"), false);
  assert.equal((await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.id, retryJobId)))[0]?.errorMessage, null);
});
