import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("摘要作业 active-head 注册幂等、租约 CAS、building 隔离和取消清理", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "摘要 store 集成测试只能运行在隔离库");
  const [{ db, pool }, schema, drizzle, store] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-summary-store.ts")
  ]);
  const createdBy = 987_101;
  let projectId = 0;
  t.after(async () => {
    try {
      if (projectId) {
        await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, createdBy));
        await db.delete(schema.researchContextPacketItems).where(drizzle.eq(schema.researchContextPacketItems.projectId, projectId));
        await db.delete(schema.researchSummaryEvidenceAnchors).where(drizzle.eq(schema.researchSummaryEvidenceAnchors.projectId, projectId));
        await db.delete(schema.researchSummaryInputs).where(drizzle.eq(schema.researchSummaryInputs.projectId, projectId));
        await db.delete(schema.researchSummaryNodes).where(drizzle.eq(schema.researchSummaryNodes.projectId, projectId));
        await db.delete(schema.researchSummaryJobs).where(drizzle.eq(schema.researchSummaryJobs.projectId, projectId));
        await db.delete(schema.researchCorpusSourceHeads).where(drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectId));
        await db.delete(schema.researchChunkEmbeddings).where(drizzle.eq(schema.researchChunkEmbeddings.projectId, projectId));
        await db.delete(schema.researchSourceChunks).where(drizzle.eq(schema.researchSourceChunks.projectId, projectId));
        await db.update(schema.researchParsedBlocks).set({ parentBlockId: null })
          .where(drizzle.eq(schema.researchParsedBlocks.projectId, projectId));
        await db.delete(schema.researchParsedBlocks).where(drizzle.eq(schema.researchParsedBlocks.projectId, projectId));
        await db.delete(schema.researchIngestionJobs).where(drizzle.eq(schema.researchIngestionJobs.projectId, projectId));
        await db.delete(schema.researchCorpusSources).where(drizzle.eq(schema.researchCorpusSources.projectId, projectId));
        await db.delete(schema.sourceSnapshots).where(drizzle.eq(schema.sourceSnapshots.projectId, projectId));
        await db.delete(schema.researchParserVersions).where(drizzle.eq(schema.researchParserVersions.projectId, projectId));
        await db.delete(schema.researchCorpora).where(drizzle.eq(schema.researchCorpora.projectId, projectId));
        await db.delete(schema.researchSourceObjects).where(drizzle.eq(schema.researchSourceObjects.projectId, projectId));
        await db.delete(schema.researchSources).where(drizzle.eq(schema.researchSources.projectId, projectId));
        await db.delete(schema.researchProjects).where(drizzle.eq(schema.researchProjects.id, projectId));
      }
    } finally {
      await removeResearchTestUsers([createdBy]);
      await pool.end();
    }
  });
  await seedResearchTestUsers([{ id: createdBy }]);

  const [projectInsert] = await db.insert(schema.researchProjects).values({ ownerId: createdBy, title: `摘要-store-${randomUUID()}` });
  projectId = Number(projectInsert.insertId);
  const [corpusInsert] = await db.insert(schema.researchCorpora).values({
    publicId: randomUUID(), projectId, name: "摘要语料", createdBy
  });
  const corpusId = Number(corpusInsert.insertId);
  const objectHash = sha256("摘要 store 文献");
  const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
    publicId: randomUUID(), projectId, sha256: objectHash, byteSize: 30,
    storageProvider: "local", storageBucket: "test", storageKey: `sha256/${objectHash}`,
    originalFilename: "summary.md", mediaType: "text/markdown", detectedFormat: "markdown", createdBy
  });
  const objectId = Number(objectInsert.insertId);
  const [sourceInsert] = await db.insert(schema.researchSources).values({
    projectId, canonicalType: "upload", canonicalKey: `upload:${objectHash}`,
    title: "摘要来源", sourceType: "text", provider: "private_upload", createdBy
  });
  const sourceId = Number(sourceInsert.insertId);
  const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
    projectId, sourceId, objectId, contentHash: objectHash, snapshotType: "fulltext",
    provider: "private_upload", rawPayload: { fixture: true }, retrievedAt: new Date(), parserVersion: "fixture-v1"
  });
  const snapshotId = Number(snapshotInsert.insertId);
  const [parserInsert] = await db.insert(schema.researchParserVersions).values({
    publicId: randomUUID(), projectId, parserName: "fixture", parserVersion: "fixture-v1",
    artifactDigest: "fixture", configHash: sha256("fixture-config"), supportedFormats: ["text/markdown"], createdBy
  });
  const parserVersionId = Number(parserInsert.insertId);
  const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
    publicId: randomUUID(), projectId, corpusId, sourceId, snapshotId, objectId, status: "ready", createdBy
  });
  const corpusSourceId = Number(corpusSourceInsert.insertId);
  const [ingestionInsert] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
    status: "completed", phase: "finalize", requestKey: randomUUID(), inputHash: sha256("ingestion"),
    createdBy, completedAt: new Date()
  });
  const ingestionJobId = Number(ingestionInsert.insertId);
  await db.insert(schema.researchCorpusSourceHeads).values({
    projectId, corpusSourceId, snapshotId, ingestionJobId, activatedAt: new Date()
  });
  const content = "这是一段只能在用户确认后发送给摘要模型的逐字来源。";
  const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(), projectId, corpusSourceId, snapshotId, ingestionJobId, parserVersionId,
    chunkKey: sha256("summary-chunk"), ordinal: 0, strategy: "fixture", strategyVersion: "v1",
    sectionPath: ["研究结论"], content, contentHash: sha256(content)
  });
  const chunkId = Number(chunkInsert.insertId);
  const environment = {
    RESEARCH_SUMMARY_OUTBOUND_POLICY: "require_confirmation",
    RESEARCH_SUMMARY_MODE: "model",
    RESEARCH_SUMMARY_MODEL_ID: "deepseek-v4-flash",
    RESEARCH_SUMMARY_MAX_ATTEMPTS: "2"
  };
  const requestKey = randomUUID();
  const externalApproval = {
    policy: "require_confirmation" as const,
    confirmationVersion: "summary-outbound-v1",
    confirmedBy: createdBy,
    confirmedAt: new Date(),
    modelAlias: "deepseek-v4-flash"
  };

  await db.insert(schema.projectMembers).values({ projectId, userId: createdBy, role: "viewer" });
  await assert.rejects(store.createOrReuseResearchSummaryJob({
    projectId, corpusSourceId, requestKey: randomUUID(), createdBy, externalApproval, environment
  }), /owner\/editor/);
  await db.update(schema.projectMembers).set({ role: "owner" }).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, projectId),
    drizzle.eq(schema.projectMembers.userId, createdBy)
  ));

  await assert.rejects(store.createOrReuseResearchSummaryJob({
    projectId, corpusSourceId, requestKey: randomUUID(), createdBy,
    externalApproval: { ...externalApproval, policy: "allow_configured" }, environment
  }), /确认策略与当前部署策略不一致/);
  assert.equal((await db.select().from(schema.researchSummaryJobs)
    .where(drizzle.eq(schema.researchSummaryJobs.projectId, projectId))).length, 0, "策略拒绝不得产生半作业");

  const first = await store.createOrReuseResearchSummaryJob({
    projectId, corpusSourceId, requestKey, createdBy, externalApproval, environment
  });
  assert.equal(first.idempotent, false);
  assert.equal(first.reused, false);
  const replay = await store.createOrReuseResearchSummaryJob({
    projectId, corpusSourceId, requestKey, createdBy, externalApproval, environment
  });
  assert.equal(replay.job.id, first.job.id);
  assert.equal(replay.idempotent, true);
  const disclosureAudits = await db.select().from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, createdBy),
    drizzle.eq(schema.auditLogs.action, "research_summary.disclose_create")
  ));
  assert.equal(disclosureAudits.length, 1, "幂等 replay 不得重复写出站披露审计");
  assert.equal(disclosureAudits[0]?.targetId, first.job.publicId);
  assert.doesNotMatch(JSON.stringify(disclosureAudits[0]?.afterValue), /逐字来源|prompt|api.?key|raw.*body/i);

  const beforePolicy = process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY;
  process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY = "require_confirmation";
  try {
    const claimed = await store.claimNextResearchSummaryJob("summary-worker-a", 30_000);
    assert.equal(claimed?.job.id, first.job.id);
    assert.equal(await store.claimNextResearchSummaryJob("summary-worker-b", 30_000), null, "有效租约不得被第二 worker 抢占");
    await db.update(schema.projectMembers).set({ role: "viewer" }).where(drizzle.and(
      drizzle.eq(schema.projectMembers.projectId, projectId),
      drizzle.eq(schema.projectMembers.userId, createdBy)
    ));
    assert.equal(await store.renewResearchSummaryLease(first.job.id, "summary-worker-a", 30_000), false,
      "确认人撤去写权限后不得续租或继续外发");
    await db.update(schema.projectMembers).set({ role: "owner" }).where(drizzle.and(
      drizzle.eq(schema.projectMembers.projectId, projectId),
      drizzle.eq(schema.projectMembers.userId, createdBy)
    ));
    const persisted = await store.persistResearchSummaryNode({
      jobId: first.job.id,
      owner: "summary-worker-a",
      node: {
        level: "chunk", nodeKey: sha256("node"), ordinal: 0,
        inputHash: sha256("node-input"), outputHash: sha256("node-output"), summaryText: "逐字摘要",
        coverage: 1, qualityMetrics: { fixture: true }, inputTokenCount: 10, outputTokenCount: 4
      },
      inputs: [{ ordinal: 0, inputKind: "chunk", inputChunkId: chunkId, inputHash: sha256(content) }],
      anchors: [{
        chunkId, anchorKey: sha256("anchor"), ordinal: 0, quoteStart: 0,
        quoteEnd: 3, quoteHash: sha256(content.slice(0, 3))
      }]
    });
    assert.equal(persisted.row.status, "building");
    assert.equal((await db.select().from(schema.researchSummaryNodes)
      .where(drizzle.eq(schema.researchSummaryNodes.status, "ready"))).length, 0, "finalize 前不得暴露 ready 节点");
    const live = await store.findResearchSummaryJob(first.job.id);
    assert.ok(live);
    assert.equal(await store.cancelResearchSummaryJob({
      projectId, jobId: first.job.id, expectedVersion: live!.version, requestedBy: createdBy
    }), true);
    assert.equal((await db.select().from(schema.researchSummaryNodes)
      .where(drizzle.eq(schema.researchSummaryNodes.summaryJobId, first.job.id))).length, 0, "取消必须清除 building 半树");
    assert.equal((await store.findResearchSummaryJob(first.job.id))?.status, "cancelled");
  } finally {
    if (beforePolicy === undefined) delete process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY;
    else process.env.RESEARCH_SUMMARY_OUTBOUND_POLICY = beforePolicy;
  }
});
