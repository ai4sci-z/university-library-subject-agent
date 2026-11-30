import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseResearchSource, RESEARCH_TEXT_PARSER_VERSION } from "../src/lib/research-ingestion-parser.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("摄取作业租约 CAS、暂停恢复、派生幂等和完成状态持久化", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "摄取集成测试只能运行在隔离库");
  const [{ db, pool }, schema, drizzle, store] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-ingestion-store.ts")
  ]);
  const marker = randomUUID();
  const createdBy = 979_001;
  let projectId = 0;
  t.after(async () => {
    if (projectId) {
      await db.delete(schema.researchChunkEmbeddings).where(drizzle.eq(schema.researchChunkEmbeddings.projectId, projectId));
      await db.delete(schema.researchCorpusSourceHeads).where(drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectId));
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
    await removeResearchTestUsers([createdBy]);
    await pool.end();
  });

  await seedResearchTestUsers([{ id: createdBy }]);
  const [projectResult] = await db.insert(schema.researchProjects).values({ ownerId: createdBy, title: `摄取测试-${marker}` });
  projectId = Number(projectResult.insertId);
  const bytes = Buffer.from("# 研究标题\n\n第一段。\n\n第二段。", "utf8");
  const sha256 = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
  const [objectResult] = await db.insert(schema.researchSourceObjects).values({
    publicId: randomUUID(), projectId, sha256, byteSize: bytes.length, storageProvider: "local",
    storageBucket: "test", storageKey: `sha256/${sha256.slice(0, 2)}/${sha256}`,
    originalFilename: "fixture.md", mediaType: "text/markdown", detectedFormat: "markdown", createdBy
  });
  const objectId = Number(objectResult.insertId);
  const [sourceResult] = await db.insert(schema.researchSources).values({
    projectId, canonicalType: "upload-sha256", canonicalKey: sha256, title: "摄取 fixture",
    sourceType: "book", provider: "upload", createdBy
  });
  const sourceId = Number(sourceResult.insertId);
  const [snapshotResult] = await db.insert(schema.sourceSnapshots).values({
    projectId, sourceId, objectId, contentHash: sha256, snapshotType: "fulltext", provider: "upload",
    rawPayload: { objectId }, retrievedAt: new Date(), parserVersion: "unparsed"
  });
  const snapshotId = Number(snapshotResult.insertId);
  const [corpusResult] = await db.insert(schema.researchCorpora).values({
    publicId: randomUUID(), projectId, name: "测试语料", createdBy
  });
  const corpusId = Number(corpusResult.insertId);
  const configHash = "c".repeat(64);
  const [parserResult] = await db.insert(schema.researchParserVersions).values({
    publicId: randomUUID(), projectId, parserName: "research-text", parserVersion: RESEARCH_TEXT_PARSER_VERSION,
    artifactDigest: "unit-test", configHash, supportedFormats: ["txt", "md"], capabilities: { deterministic: true }, createdBy
  });
  const parserVersionId = Number(parserResult.insertId);
  const [corpusSourceResult] = await db.insert(schema.researchCorpusSources).values({
    publicId: randomUUID(), projectId, corpusId, sourceId, snapshotId, objectId, createdBy
  });
  const corpusSourceId = Number(corpusSourceResult.insertId);
  const inputHash = store.researchIngestionInputHash({
    objectSha256: sha256, parserVersionId, parserVersion: RESEARCH_TEXT_PARSER_VERSION, parserConfigHash: configHash
  });
  const [jobResult] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
    requestKey: randomUUID(), inputHash, createdBy
  });
  const jobId = Number(jobResult.insertId);

  const first = await store.claimNextResearchIngestionJob("worker-a", 30_000);
  assert.equal(first?.job.id, jobId);
  assert.equal(first?.job.attempt, 1);
  assert.equal(await store.claimNextResearchIngestionJob("worker-b", 30_000), null, "有效租约不可抢占");
  const checkpoint = await store.checkpointResearchIngestion({
    jobId, owner: "worker-a", expectedCheckpointVersion: 0, phase: "parse",
    checkpoint: { schemaVersion: 1, verified: true }, processedBytes: bytes.length
  });
  assert.equal(checkpoint.state, "running");
  assert.equal((await store.checkpointResearchIngestion({
    jobId, owner: "worker-a", expectedCheckpointVersion: 0, phase: "parse", checkpoint: { schemaVersion: 1 }
  })).state, "lease_lost", "陈旧 checkpointVersion 不得覆盖新检查点");

  assert.equal(await store.requestResearchIngestionPause(jobId, createdBy, "测试暂停"), true);
  const paused = await store.checkpointResearchIngestion({
    jobId, owner: "worker-a", expectedCheckpointVersion: checkpoint.checkpointVersion,
    phase: "parse", checkpoint: { schemaVersion: 1, verified: true }
  });
  assert.equal(paused.state, "paused");
  assert.equal(await store.resumeResearchIngestion(jobId), true);
  const resumed = await store.claimNextResearchIngestionJob("worker-b", 30_000);
  assert.equal(resumed?.job.id, jobId);
  assert.equal(resumed?.checkpoint.verified, true, "恢复后必须从持久化 checkpoint 接续");

  const parsed = parseResearchSource({ bytes, mimeType: "text/markdown" });
  const blockIds = await store.persistResearchParsedBlocks({ job: resumed!.job, parsed });
  await store.persistResearchParsedBlocks({ job: resumed!.job, parsed });
  await store.persistResearchSourceChunks({ job: resumed!.job, parsed, blockIds });
  await store.persistResearchSourceChunks({ job: resumed!.job, parsed, blockIds });
  assert.equal((await db.select().from(schema.researchParsedBlocks).where(drizzle.eq(schema.researchParsedBlocks.ingestionJobId, jobId))).length, parsed.blocks.length);
  assert.equal((await db.select().from(schema.researchSourceChunks).where(drizzle.eq(schema.researchSourceChunks.ingestionJobId, jobId))).length, parsed.chunks.length);

  assert.equal(await store.completeResearchIngestion({
    jobId, owner: "worker-b", expectedCheckpointVersion: resumed!.job.checkpointVersion,
    checkpoint: {
      schemaVersion: 1,
      processedBlocks: parsed.blocks.length,
      processedChunks: parsed.chunks.length,
      embeddingDeferred: true,
      embeddingReason: "not_configured"
    }
  }), true);
  const completed = await store.findResearchIngestionJob(jobId);
  assert.equal(completed?.status, "completed");
  assert.equal(store.parseResearchIngestionCheckpoint(completed?.checkpoint).embeddingDeferred, true);
  const [corpusSource] = await db.select().from(schema.researchCorpusSources).where(drizzle.eq(schema.researchCorpusSources.id, corpusSourceId));
  assert.equal(corpusSource?.status, "ready");
  const [firstHead] = await db.select().from(schema.researchCorpusSourceHeads).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, corpusSourceId)
  ));
  assert.equal(firstHead?.ingestionJobId, jobId);
  assert.equal(firstHead?.snapshotId, snapshotId);
  assert.equal(firstHead?.generation, 1);

  const createRunningGeneration = async (owner: string) => {
    const [result] = await db.insert(schema.researchIngestionJobs).values({
      publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
      requestKey: randomUUID(), inputHash, createdBy, status: "running", phase: "chunk",
      leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 60_000), attempt: 1
    });
    const id = Number(result.insertId);
    const [running] = await db.select().from(schema.researchIngestionJobs)
      .where(drizzle.eq(schema.researchIngestionJobs.id, id));
    assert.ok(running);
    const generationBlocks = await store.persistResearchParsedBlocks({ job: running, parsed });
    await store.persistResearchSourceChunks({ job: running, parsed, blockIds: generationBlocks });
    return { id, owner, checkpointVersion: running.checkpointVersion };
  };
  const [generationTwo, generationThree] = await Promise.all([
    createRunningGeneration("worker-generation-2"),
    createRunningGeneration("worker-generation-3")
  ]);
  const completionResults = await Promise.all([generationTwo, generationThree].map((generation) =>
    store.completeResearchIngestion({
      jobId: generation.id,
      owner: generation.owner,
      expectedCheckpointVersion: generation.checkpointVersion,
      checkpoint: { schemaVersion: 1, processedBlocks: parsed.blocks.length, processedChunks: parsed.chunks.length }
    })));
  assert.deepEqual(completionResults, [true, true]);
  const headsAfterConcurrentComplete = await db.select().from(schema.researchCorpusSourceHeads).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, corpusSourceId)
  ));
  assert.equal(headsAfterConcurrentComplete.length, 1, "每个 project+corpusSource 最终只能存在一个活动 head");
  assert.equal(headsAfterConcurrentComplete[0]?.generation, 3, "两个并发完成事务必须各自单调推进 generation");
  assert.ok([generationTwo.id, generationThree.id].includes(headsAfterConcurrentComplete[0]!.ingestionJobId));
  const completedGenerations = await db.select({ id: schema.researchIngestionJobs.id, status: schema.researchIngestionJobs.status })
    .from(schema.researchIngestionJobs).where(drizzle.inArray(schema.researchIngestionJobs.id, [generationTwo.id, generationThree.id]));
  assert.equal(completedGenerations.every((item) => item.status === "completed"), true);

  const [cancelJobResult] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
    requestKey: randomUUID(), inputHash, createdBy
  });
  const cancelJobId = Number(cancelJobResult.insertId);
  const cancelClaim = await store.claimNextResearchIngestionJob("worker-c", 30_000);
  assert.equal(cancelClaim?.job.id, cancelJobId);
  const cancelBlocks = await store.persistResearchParsedBlocks({ job: cancelClaim!.job, parsed });
  await store.persistResearchSourceChunks({ job: cancelClaim!.job, parsed, blockIds: cancelBlocks });
  assert.equal(await store.requestResearchIngestionCancel(cancelJobId, createdBy, "撤销部分派生数据"), true);
  const cancelCheckpoint = await store.checkpointResearchIngestion({
    jobId: cancelJobId,
    owner: "worker-c",
    expectedCheckpointVersion: cancelClaim!.job.checkpointVersion,
    phase: "chunk",
    checkpoint: { schemaVersion: 1, processedBlocks: parsed.blocks.length, processedChunks: parsed.chunks.length }
  });
  assert.equal(cancelCheckpoint.state, "cancelled");
  assert.equal((await db.select().from(schema.researchParsedBlocks)
    .where(drizzle.eq(schema.researchParsedBlocks.ingestionJobId, cancelJobId))).length, 0);
  assert.equal((await db.select().from(schema.researchSourceChunks)
    .where(drizzle.eq(schema.researchSourceChunks.ingestionJobId, cancelJobId))).length, 0);

  const [abandonedJobResult] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
    requestKey: randomUUID(), inputHash, createdBy
  });
  const abandonedJobId = Number(abandonedJobResult.insertId);
  const leaseStart = new Date("2026-01-01T00:00:00.000Z");
  const abandonedClaim = await store.claimNextResearchIngestionJob("worker-abandoned", 1, leaseStart);
  assert.equal(abandonedClaim?.job.id, abandonedJobId);
  assert.equal(await store.requestResearchIngestionCancel(abandonedJobId, createdBy, "worker 已失联"), true);
  assert.equal(await store.claimNextResearchIngestionJob("worker-d", 30_000, new Date(leaseStart.getTime() + 2)), null,
    "已请求取消且租约过期的作业不得被重新认领");
  const abandoned = await store.findResearchIngestionJob(abandonedJobId);
  assert.equal(abandoned?.status, "cancelled", "下一次轮询必须收敛失联 worker 的取消请求");
});
