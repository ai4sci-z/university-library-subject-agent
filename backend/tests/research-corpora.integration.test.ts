import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

test("项目语料 ACL、摄取 CAS、block 定位与 completed chunk 检索形成闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "科研语料集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const ownerId = 984_001;
  const editorId = 984_002;
  const reviewerId = 984_003;
  const viewerId = 984_004;
  const outsiderId = 984_005;
  const projectIds: number[] = [];
  const caller = (id: number, name: string) => appRouter.createCaller({
    user: { id, name, role: "user" as const },
    authMethod: "local" as const,
    requestId: `${marker}-${id}`,
    clientAddressHash: "research-corpus-test"
  });
  const owner = caller(ownerId, "语料项目所有者");
  const editor = caller(editorId, "语料项目编辑者");
  const reviewer = caller(reviewerId, "语料项目审阅者");
  const viewer = caller(viewerId, "语料项目查看者");
  const outsider = caller(outsiderId, "非项目成员");

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.researchChunkEmbeddings).where(drizzle.inArray(schema.researchChunkEmbeddings.projectId, projectIds));
        await db.delete(schema.researchCorpusSourceHeads).where(drizzle.inArray(schema.researchCorpusSourceHeads.projectId, projectIds));
        await db.delete(schema.researchSourceChunks).where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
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
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, [ownerId, editorId, reviewerId, viewerId, outsiderId]));
    } finally {
      await removeResearchTestUsers([ownerId, editorId, reviewerId, viewerId, outsiderId]);
      await pool.end();
    }
  });

  await seedResearchTestUsers([ownerId, editorId, reviewerId, viewerId, outsiderId].map((id) => ({ id })));
  const project = await owner.researchProjects.create({ title: `语料摄取-${marker}` });
  projectIds.push(project.id);
  await db.insert(schema.projectMembers).values([
    { projectId: project.id, userId: editorId, role: "editor" },
    { projectId: project.id, userId: reviewerId, role: "reviewer" },
    { projectId: project.id, userId: viewerId, role: "viewer" }
  ]);

  const archivedCorpus = await owner.researchCorpora.create({
    projectId: project.id,
    name: "待归档语料库",
    description: "验证 editor 写权限与 CAS"
  });
  assert.match(archivedCorpus.publicId, /^[0-9a-f-]{36}$/);
  assert.equal((await reviewer.researchCorpora.list({ projectId: project.id, status: "active" })).items.length, 1);
  assert.equal((await viewer.researchCorpora.list({ projectId: project.id, status: "active" })).items.length, 1);
  await assert.rejects(
    reviewer.researchCorpora.create({ projectId: project.id, name: "审阅者不得创建" }),
    /当前项目角色无权执行此操作/
  );
  await assert.rejects(
    viewer.researchCorpora.archive({ projectId: project.id, corpusId: archivedCorpus.id, expectedVersion: 1 }),
    /当前项目角色无权执行此操作/
  );
  await assert.rejects(
    outsider.researchCorpora.list({ projectId: project.id, status: "all" }),
    /科研项目不存在/
  );
  const archived = await editor.researchCorpora.archive({
    projectId: project.id,
    corpusId: archivedCorpus.id,
    expectedVersion: 1
  });
  assert.equal(archived.version, 2);
  assert.equal(archived.status, "archived");
  await assert.rejects(
    editor.researchCorpora.archive({ projectId: project.id, corpusId: archivedCorpus.id, expectedVersion: 1 }),
    /语料库已被其他页面修改/
  );

  const corpus = await editor.researchCorpora.create({ projectId: project.id, name: "千万字研究语料" });
  const content = "可恢复摄取必须保留来源快照、章节定位和内容摘要。";
  const objectHash = sha256(content);
  const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
    publicId: randomUUID(),
    projectId: project.id,
    sha256: objectHash,
    byteSize: Buffer.byteLength(content),
    storageProvider: "local-private",
    storageBucket: "research-test",
    storageKey: `sha256/${objectHash.slice(0, 2)}/${objectHash}`,
    originalFilename: "research.txt",
    mediaType: "text/plain",
    detectedFormat: "text",
    license: "test-only",
    createdBy: ownerId
  });
  const objectId = Number(objectInsert.insertId);
  const [sourceInsert] = await db.insert(schema.researchSources).values({
    projectId: project.id,
    canonicalType: "upload",
    canonicalKey: `upload:${objectHash}`,
    title: "可恢复摄取测试来源",
    sourceType: "book",
    provider: "private_upload",
    license: "test-only",
    createdBy: ownerId
  });
  const sourceId = Number(sourceInsert.insertId);
  const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
    projectId: project.id,
    sourceId,
    objectId,
    contentHash: objectHash,
    snapshotType: "fulltext",
    provider: "private_upload",
    license: "test-only",
    rawPayload: { objectId, byteSize: Buffer.byteLength(content) },
    retrievedAt: new Date(),
    parserVersion: "research-text-v1"
  });
  const snapshotId = Number(snapshotInsert.insertId);
  const [parserInsert] = await db.insert(schema.researchParserVersions).values({
    publicId: randomUUID(),
    projectId: project.id,
    parserName: "research-text",
    parserVersion: "1.0.0",
    artifactDigest: `sha256:${sha256("parser-v1")}`,
    configHash: sha256("chunk=1200"),
    supportedFormats: ["text/plain", "text/markdown"],
    capabilities: ["heading", "paragraph", "locator"],
    createdBy: ownerId
  });
  const parserVersionId = Number(parserInsert.insertId);
  const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusId: corpus.id,
    sourceId,
    snapshotId,
    objectId,
    status: "ready",
    createdBy: ownerId
  });
  const corpusSourceId = Number(corpusSourceInsert.insertId);

  const jobBase = {
    projectId: project.id,
    corpusId: corpus.id,
    corpusSourceId,
    snapshotId,
    parserVersionId,
    inputHash: sha256(`${objectHash}:parser-v1`),
    createdBy: ownerId
  };
  const [queuedInsert] = await db.insert(schema.researchIngestionJobs).values({
    ...jobBase,
    publicId: randomUUID(),
    requestKey: randomUUID(),
    status: "queued"
  });
  const queuedJobId = Number(queuedInsert.insertId);
  const [completedInsert] = await db.insert(schema.researchIngestionJobs).values({
    ...jobBase,
    publicId: randomUUID(),
    requestKey: randomUUID(),
    status: "completed",
    phase: "finalize",
    completedAt: new Date()
  });
  const completedJobId = Number(completedInsert.insertId);
  const [failedInsert] = await db.insert(schema.researchIngestionJobs).values({
    ...jobBase,
    publicId: randomUUID(),
    requestKey: randomUUID(),
    status: "failed",
    errorCode: "parser_failure",
    errorMessage: "synthetic failure",
    deadLetteredAt: new Date()
  });
  const failedJobId = Number(failedInsert.insertId);

  const blockHash = sha256(content);
  const [blockInsert] = await db.insert(schema.researchParsedBlocks).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: completedJobId,
    parserVersionId,
    blockKind: "paragraph",
    ordinal: 0,
    pageStart: 12,
    pageEnd: 12,
    sectionPath: ["第一章", "摄取恢复"],
    content,
    contentHash: blockHash,
    confidence: "0.99900"
  });
  const blockId = Number(blockInsert.insertId);
  const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: completedJobId,
    parserVersionId,
    parsedBlockId: blockId,
    chunkKey: sha256("completed-chunk"),
    ordinal: 0,
    strategy: "paragraph-window",
    strategyVersion: "1.0.0",
    startOffset: 0,
    endOffset: content.length,
    pageStart: 12,
    pageEnd: 12,
    sectionPath: ["第一章", "摄取恢复"],
    tokenCount: 24,
    content,
    contentHash: blockHash
  });
  const completedChunkId = Number(chunkInsert.insertId);
  await db.insert(schema.researchCorpusSourceHeads).values({
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: completedJobId,
    generation: 1,
    activatedAt: new Date()
  });
  await db.insert(schema.researchChunkEmbeddings).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: completedJobId,
    chunkId: completedChunkId,
    provider: "test",
    model: "test-embedding",
    modelVersion: "1",
    dimensions: 3,
    inputHash: blockHash,
    embedding: [0.1, 0.2, 0.3],
    status: "ready"
  });
  const anchorContent = `semantic-anchor-${marker} 研究方法与来源定位`;
  const similarContent = `semantic-anchor-${marker} 研究方法的来源依据与定位说明`;
  const [anchorChunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: completedJobId,
    parserVersionId,
    chunkKey: sha256("semantic-anchor-chunk"),
    ordinal: 2,
    strategy: "paragraph-window",
    strategyVersion: "1.0.0",
    startOffset: 0,
    endOffset: anchorContent.length,
    sectionPath: ["第二章", "语义锚点"],
    tokenCount: 12,
    content: anchorContent,
    contentHash: sha256(anchorContent)
  });
  const anchorChunkId = Number(anchorChunkInsert.insertId);
  const [similarChunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: completedJobId,
    parserVersionId,
    chunkKey: sha256("semantic-similar-chunk"),
    ordinal: 3,
    strategy: "paragraph-window",
    strategyVersion: "1.0.0",
    startOffset: 0,
    endOffset: similarContent.length,
    sectionPath: ["第二章", "语义相似"],
    tokenCount: 14,
    content: similarContent,
    contentHash: sha256(similarContent)
  });
  const similarChunkId = Number(similarChunkInsert.insertId);
  await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(),
    projectId: project.id,
    corpusSourceId,
    snapshotId,
    ingestionJobId: queuedJobId,
    parserVersionId,
    chunkKey: sha256("partial-chunk"),
    ordinal: 1,
    strategy: "paragraph-window",
    strategyVersion: "1.0.0",
    content: `${content} 此条仍在排队，不得被检索。`,
    contentHash: sha256(`${content}:partial`)
  });

  const jobs = await reviewer.researchCorpora.ingestions.list({ projectId: project.id, corpusId: corpus.id, status: "all" });
  assert.equal(jobs.items.length, 3);
  const forbiddenIngestionFields = [
    "requestKey", "inputHash", "parserVersionId", "checkpoint", "leaseOwner", "leaseExpiresAt",
    "heartbeatAt", "pauseRequestedBy", "pauseReason", "cancelRequestedBy", "cancelReason",
    "nextAttemptAt", "errorCode", "deadLetteredAt", "createdBy"
  ];
  for (const job of jobs.items) {
    for (const field of forbiddenIngestionFields) {
      assert.equal(Object.hasOwn(job, field), false, `摄取列表不得返回内部字段 ${field}`);
    }
  }
  const safeFailed = jobs.items.find((job) => job.id === failedJobId);
  assert.ok(safeFailed?.errorMessage);
  assert.equal(safeFailed?.errorMessage.includes("synthetic failure"), false, "不得返回 worker 原始错误正文");
  const queuedView = await viewer.researchCorpora.ingestions.byId({ projectId: project.id, ingestionId: queuedJobId });
  assert.equal(queuedView.id, queuedJobId);
  for (const field of forbiddenIngestionFields) assert.equal(Object.hasOwn(queuedView, field), false, `摄取详情不得返回内部字段 ${field}`);
  await assert.rejects(
    outsider.researchCorpora.ingestions.byId({ projectId: project.id, ingestionId: queuedJobId }),
    /科研项目不存在/
  );
  await assert.rejects(
    reviewer.researchCorpora.ingestions.pause({ projectId: project.id, ingestionId: queuedJobId, expectedVersion: 1 }),
    /当前项目角色无权执行此操作/
  );

  const paused = await editor.researchCorpora.ingestions.pause({
    projectId: project.id,
    ingestionId: queuedJobId,
    expectedVersion: 1,
    reason: "验证 checkpoint 安全暂停"
  });
  assert.equal(paused.status, "paused");
  assert.equal(paused.version, 2);
  await assert.rejects(
    editor.researchCorpora.ingestions.resume({ projectId: project.id, ingestionId: queuedJobId, expectedVersion: 1 }),
    /已被其他页面或 worker 修改/
  );
  const resumed = await editor.researchCorpora.ingestions.resume({ projectId: project.id, ingestionId: queuedJobId, expectedVersion: 2 });
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.version, 3);
  await db.update(schema.researchIngestionJobs).set({
    status: "running",
    leaseOwner: "api-integration-worker",
    leaseExpiresAt: new Date(Date.now() + 30_000)
  }).where(drizzle.eq(schema.researchIngestionJobs.id, queuedJobId));
  const cancelled = await editor.researchCorpora.ingestions.cancel({
    projectId: project.id,
    ingestionId: queuedJobId,
    expectedVersion: 3,
    reason: "用户取消"
  });
  assert.equal(cancelled.status, "running", "运行中的 worker 必须在 checkpoint 边界确认取消");
  assert.equal(cancelled.requestedStatus, "cancelled");
  assert.equal(cancelled.pendingWorkerAcknowledgement, true);
  assert.equal(cancelled.version, 4);
  const cancelRequested = await owner.researchCorpora.ingestions.byId({ projectId: project.id, ingestionId: queuedJobId });
  assert.equal(cancelRequested.status, "running");
  const [internalCancelRequested] = await db.select({
    leaseOwner: schema.researchIngestionJobs.leaseOwner,
    cancelRequestedAt: schema.researchIngestionJobs.cancelRequestedAt
  }).from(schema.researchIngestionJobs).where(drizzle.eq(schema.researchIngestionJobs.id, queuedJobId));
  assert.equal(internalCancelRequested?.leaseOwner, "api-integration-worker", "取消请求不能提前抢走 worker 租约");
  assert.ok(internalCancelRequested?.cancelRequestedAt);
  await db.update(schema.researchCorpusSources).set({ status: "failed" })
    .where(drizzle.eq(schema.researchCorpusSources.id, corpusSourceId));
  const retried = await owner.researchCorpora.ingestions.retry({
    projectId: project.id,
    ingestionId: failedJobId,
    expectedVersion: 1
  });
  assert.equal(retried.status, "queued");
  assert.equal(retried.version, 2);
  const [retrySource] = await db.select({ status: schema.researchCorpusSources.status })
    .from(schema.researchCorpusSources).where(drizzle.eq(schema.researchCorpusSources.id, corpusSourceId));
  assert.equal(retrySource?.status, "pending", "人工重试必须让失败来源重新进入可认领状态");
  await db.update(schema.researchCorpusSources).set({ status: "ready" })
    .where(drizzle.eq(schema.researchCorpusSources.id, corpusSourceId));
  await assert.rejects(
    owner.researchCorpora.ingestions.retry({ projectId: project.id, ingestionId: failedJobId, expectedVersion: 2 }),
    /不能执行重试/
  );

  const blocks = await reviewer.researchCorpora.blocks.sample({
    projectId: project.id,
    corpusSourceId,
    ingestionId: completedJobId,
    limit: 10
  });
  assert.equal(blocks.items.length, 1);
  assert.equal(blocks.items[0]?.snapshotId, snapshotId);
  assert.deepEqual(blocks.items[0]?.sectionPath, ["第一章", "摄取恢复"]);
  await assert.rejects(
    reviewer.researchCorpora.blocks.sample({ projectId: project.id, corpusSourceId: 2_147_000_000, limit: 10 }),
    /语料来源不存在/
  );

  const search = await viewer.researchCorpora.chunks.search({
    projectId: project.id,
    corpusId: corpus.id,
    query: "来源快照",
    limit: 10
  });
  assert.equal(search.items.length, 1, "未完成作业的 chunk 不得进入检索结果");
  assert.equal(search.items[0]?.snapshotId, snapshotId);
  assert.equal(search.items[0]?.chunkId, completedChunkId);
  assert.deepEqual(search.items[0]?.section, ["第一章", "摄取恢复"]);
  assert.equal(search.items[0]?.locator.pageStart, 12);
  assert.equal(search.items[0]?.contentHash, blockHash);
  assert.equal((await viewer.researchCorpora.chunks.search({
    projectId: project.id,
    query: "%",
    limit: 10
  })).items.length, 0, "LIKE 通配符不得改变字面检索语义");
  const similarSearch = await viewer.researchCorpora.chunks.search({
    projectId: project.id,
    corpusId: corpus.id,
    queryChunkId: anchorChunkId,
    limit: 10
  });
  assert.equal(similarSearch.items.some((item) => item.chunkId === similarChunkId), true, "指定有效片段应召回同范围内的相似片段");
  assert.equal(similarSearch.items.some((item) => item.chunkId === anchorChunkId), false, "相似检索不得把查询片段自身作为结果");

  const listedSources = await reviewer.researchCorpora.sources.list({
    projectId: project.id,
    corpusId: corpus.id
  });
  assert.equal(listedSources.items.length, 1);
  assert.equal(listedSources.items[0]?.originalFilename, "research.txt");
  assert.equal("storageKey" in (listedSources.items[0] ?? {}), false, "只读来源列表不得泄露私有对象地址");
  await assert.rejects(
    reviewer.researchCorpora.sources.revoke({
      projectId: project.id,
      corpusSourceId,
      expectedVersion: listedSources.items[0]!.version,
      scope: "project_object",
      reason: "审阅者不得撤销来源"
    }),
    /当前项目角色无权执行此操作/
  );
  await assert.rejects(
    editor.researchCorpora.sources.revoke({
      projectId: project.id,
      corpusSourceId,
      expectedVersion: 1,
      scope: "project_object",
      reason: "验证陈旧版本保护"
    }),
    /语料来源已被其他页面修改/
  );
  const revoked = await editor.researchCorpora.sources.revoke({
    projectId: project.id,
    corpusSourceId,
    expectedVersion: listedSources.items[0]!.version,
    scope: "project_object",
    reason: "用户要求撤销整份私有文献"
  });
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.scope, "project_object");
  assert.equal(revoked.affectedSourceCount, 1);
  const [revokedObject] = await db.select().from(schema.researchSourceObjects)
    .where(drizzle.eq(schema.researchSourceObjects.id, objectId));
  assert.ok(revokedObject?.revokedAt, "project_object 撤销必须立即禁止再次读取原始对象");
  assert.equal((await db.select().from(schema.researchChunkEmbeddings)
    .where(drizzle.eq(schema.researchChunkEmbeddings.corpusSourceId, corpusSourceId))).length, 0);
  assert.equal((await db.select().from(schema.researchSourceChunks)
    .where(drizzle.eq(schema.researchSourceChunks.corpusSourceId, corpusSourceId))).length, 0);
  assert.equal((await db.select().from(schema.researchParsedBlocks)
    .where(drizzle.eq(schema.researchParsedBlocks.corpusSourceId, corpusSourceId))).length, 0);
  assert.equal((await viewer.researchCorpora.chunks.search({
    projectId: project.id,
    corpusId: corpus.id,
    query: "来源快照",
    limit: 10
  })).items.length, 0, "撤销来源不得继续进入检索结果");
  await assert.rejects(
    reviewer.researchCorpora.blocks.sample({ projectId: project.id, corpusSourceId, limit: 10 }),
    /语料来源不存在或已撤销/
  );
  const [runningAfterRevoke] = await db.select().from(schema.researchIngestionJobs)
    .where(drizzle.eq(schema.researchIngestionJobs.id, queuedJobId));
  assert.equal(runningAfterRevoke?.status, "running", "运行中的作业等待 checkpoint 安全确认");
  assert.ok(runningAfterRevoke?.cancelRequestedAt);
  const [queuedAfterRevoke] = await db.select().from(schema.researchIngestionJobs)
    .where(drizzle.eq(schema.researchIngestionJobs.id, failedJobId));
  assert.equal(queuedAfterRevoke?.status, "cancelled", "无活跃 worker 的作业应立即取消");

  const audits = await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, [ownerId, editorId]));
  for (const action of [
    "research_corpus.create",
    "research_corpus.archive",
    "research_ingestion.pause",
    "research_ingestion.resume",
    "research_ingestion.cancel",
    "research_ingestion.retry",
    "research_corpus_source.revoke"
  ]) assert.ok(audits.some((row) => row.action === action), `缺少审计事件 ${action}`);
  assert.ok(!JSON.stringify(audits).includes(content), "审计日志不得保存原文内容");

  await owner.researchProjects.archive({ projectId: project.id, version: 1 });
  await assert.rejects(
    editor.researchCorpora.create({ projectId: project.id, name: "归档项目禁止写入" }),
    /项目已归档/
  );
  await assert.rejects(
    owner.researchCorpora.ingestions.pause({ projectId: project.id, ingestionId: completedJobId, expectedVersion: 1 }),
    /项目已归档/
  );
  assert.equal((await reviewer.researchCorpora.list({ projectId: project.id, status: "all" })).items.length, 2, "归档项目仍允许只读复查");
});
