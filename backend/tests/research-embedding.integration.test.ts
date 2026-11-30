import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("科研 chunk 向量幂等持久化、失败重建、混合检索和跨项目隔离", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "科研向量集成测试只能运行在隔离库");
  const [{ db, pool }, schema, drizzle, embedding] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-embedding.ts")
  ]);
  const marker = randomUUID();
  const projectIds: number[] = [];
  const createdBy = 986_001;
  const testConfig: import("../src/lib/research-embedding.ts").ResearchEmbeddingConfig = {
    provider: "siliconflow",
    baseUrl: "https://embedding.test/v1",
    apiKey: "integration-key",
    model: "BAAI/bge-m3",
    modelVersion: "integration-v1",
    batchSize: 2,
    timeoutMs: 5_000,
    maxAttempts: 1
  };

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.researchChunkEmbeddings).where(drizzle.inArray(schema.researchChunkEmbeddings.projectId, projectIds));
        await db.delete(schema.researchCorpusSourceHeads).where(drizzle.inArray(schema.researchCorpusSourceHeads.projectId, projectIds));
        await db.delete(schema.researchSourceChunks).where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
        await db.update(schema.researchParsedBlocks).set({ parentBlockId: null })
          .where(drizzle.inArray(schema.researchParsedBlocks.projectId, projectIds));
        await db.delete(schema.researchParsedBlocks).where(drizzle.inArray(schema.researchParsedBlocks.projectId, projectIds));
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
      await removeResearchTestUsers([createdBy]);
      await pool.end();
    }
  });

  await seedResearchTestUsers([{ id: createdBy }]);

  async function createFixture(label: string, contents: string[]) {
    const [projectInsert] = await db.insert(schema.researchProjects).values({
      ownerId: createdBy,
      title: `向量项目-${label}-${marker}`
    });
    const projectId = Number(projectInsert.insertId);
    projectIds.push(projectId);
    const [corpusInsert] = await db.insert(schema.researchCorpora).values({
      publicId: randomUUID(), projectId, name: `语料-${label}`, createdBy
    });
    const corpusId = Number(corpusInsert.insertId);
    const objectHash = sha256(`${label}:${contents.join("|")}`);
    const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
      publicId: randomUUID(), projectId, sha256: objectHash, byteSize: contents.join("\n").length,
      storageProvider: "local", storageBucket: "test", storageKey: `sha256/${objectHash.slice(0, 2)}/${objectHash}`,
      originalFilename: `${label}.md`, mediaType: "text/markdown", detectedFormat: "markdown", createdBy
    });
    const objectId = Number(objectInsert.insertId);
    const [sourceInsert] = await db.insert(schema.researchSources).values({
      projectId, canonicalType: "upload", canonicalKey: `upload:${objectHash}`,
      title: `${label} 文献`, sourceType: "text", provider: "private_upload", createdBy
    });
    const sourceId = Number(sourceInsert.insertId);
    const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
      projectId, sourceId, objectId, contentHash: objectHash, snapshotType: "fulltext",
      provider: "private_upload", rawPayload: { fixture: label }, retrievedAt: new Date(), parserVersion: "fixture-v1"
    });
    const snapshotId = Number(snapshotInsert.insertId);
    const [parserInsert] = await db.insert(schema.researchParserVersions).values({
      publicId: randomUUID(), projectId, parserName: "fixture-parser", parserVersion: "v1",
      artifactDigest: "fixture", configHash: sha256("fixture-parser"), supportedFormats: ["text/markdown"], createdBy
    });
    const parserVersionId = Number(parserInsert.insertId);
    const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
      publicId: randomUUID(), projectId, corpusId, sourceId, snapshotId, objectId, status: "ready", createdBy
    });
    const corpusSourceId = Number(corpusSourceInsert.insertId);
    const jobBase = {
      projectId, corpusId, corpusSourceId, snapshotId, parserVersionId,
      inputHash: sha256(`${objectHash}:fixture`), createdBy
    };
    const [completedInsert] = await db.insert(schema.researchIngestionJobs).values({
      ...jobBase, publicId: randomUUID(), requestKey: randomUUID(), status: "completed", phase: "finalize", completedAt: new Date()
    });
    const ingestionJobId = Number(completedInsert.insertId);
    await db.insert(schema.researchCorpusSourceHeads).values({
      projectId, corpusSourceId, snapshotId, ingestionJobId, generation: 1, activatedAt: new Date()
    });
    const chunkIds: number[] = [];
    for (let ordinal = 0; ordinal < contents.length; ordinal += 1) {
      const content = contents[ordinal]!;
      const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
        publicId: randomUUID(), projectId, corpusSourceId, snapshotId, ingestionJobId, parserVersionId,
        chunkKey: sha256(`${label}:${ordinal}`), ordinal, strategy: "fixture", strategyVersion: "v1",
        sectionPath: [`${label}章`, `第${ordinal + 1}节`], content, contentHash: sha256(content)
      });
      chunkIds.push(Number(chunkInsert.insertId));
    }
    const [queuedInsert] = await db.insert(schema.researchIngestionJobs).values({
      ...jobBase, publicId: randomUUID(), requestKey: randomUUID(), status: "queued"
    });
    const partialContent = `${label} 私有排队片段不得泄漏`;
    const [partialInsert] = await db.insert(schema.researchSourceChunks).values({
      publicId: randomUUID(), projectId, corpusSourceId, snapshotId,
      ingestionJobId: Number(queuedInsert.insertId), parserVersionId,
      chunkKey: sha256(`${label}:queued`), ordinal: 99, strategy: "fixture", strategyVersion: "v1",
      content: partialContent, contentHash: sha256(partialContent)
    });
    return { projectId, corpusId, corpusSourceId, snapshotId, parserVersionId, ingestionJobId, chunkIds, partialChunkId: Number(partialInsert.insertId) };
  }

  const projectA = await createFixture("甲", [
    "量子计算可以加速特定线性代数问题。",
    "经典流体力学采用有限体积法求解。",
    "Evidence-42 checkpoint 恢复机制保证任务不中断。"
  ]);
  const projectB = await createFixture("乙", ["乙项目独有机密术语 project-beta-secret。"]);

  const vectorFor = (text: string): number[] => {
    if (text.includes("量子")) return [1, 0, 0];
    if (text.includes("流体")) return [0, 1, 0];
    if (text.includes("checkpoint") || text.includes("Evidence-42")) return [0, 0, 1];
    if (text.includes("project-beta-secret")) return [0.5, 0.5, 0.5];
    return [0.8, 0.1, 0.1];
  };
  const successfulFetch: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: request.input.map((text, index) => ({ index, embedding: vectorFor(text) })) });
  };

  const first = await embedding.embedAndPersistResearchChunks({
    projectId: projectA.projectId,
    corpusId: projectA.corpusId,
    config: testConfig,
    dependencies: { fetch: successfulFetch }
  });
  assert.deepEqual(first, { status: "completed", selected: 3, embedded: 3, skipped: 0, failed: 0, dimensions: 3 });
  assert.ok((await db.select().from(schema.researchChunkEmbeddings)
    .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, projectA.projectId)))
    .every((row) => row.spaceHash === embedding.researchEmbeddingSpaceHash(testConfig)));
  const replay = await embedding.embedAndPersistResearchChunks({
    projectId: projectA.projectId,
    corpusId: projectA.corpusId,
    config: testConfig,
    dependencies: { fetch: async () => { throw new Error("幂等重放不应调用上游"); } }
  });
  assert.equal(replay.skipped, 3);
  assert.equal(replay.embedded, 0);
  assert.equal((await db.select().from(schema.researchChunkEmbeddings)
    .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, projectA.projectId))).length, 3);
  assert.equal((await db.select().from(schema.researchChunkEmbeddings)
    .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, projectB.projectId))).length, 0, "项目 A 的向量任务不能触碰项目 B");

  const hybrid = await embedding.searchResearchCorpus({
    projectId: projectA.projectId,
    corpusId: projectA.corpusId,
    query: "量子算法",
    limit: 3,
    config: testConfig,
    dependencies: { fetch: successfulFetch }
  });
  assert.equal(hybrid.mode, "hybrid");
  assert.equal(hybrid.degradedReason, undefined);
  assert.equal(hybrid.items[0]?.chunkId, projectA.chunkIds[0]);
  assert.ok(hybrid.items.some((item) => item.keywordRank !== null && item.vectorRank !== null));
  assert.ok(hybrid.items.some((item) => item.keywordRank === null && item.vectorRank !== null), "向量通道须实际贡献关键词未命中的片段");
  assert.ok(!hybrid.items.some((item) => item.chunkId === projectA.partialChunkId), "queued 来源的 chunk 不得参与任一检索通道");
  assert.ok(hybrid.items.every((item) => projectA.chunkIds.includes(item.chunkId)));

  const keywordFallback = await embedding.searchResearchCorpus({
    projectId: projectA.projectId,
    query: "Evidence-42 checkpoint",
    limit: 3,
    config: null
  });
  assert.equal(keywordFallback.mode, "keyword_fallback");
  assert.equal(keywordFallback.degradedReason, "not_configured");
  assert.equal(keywordFallback.items[0]?.chunkId, projectA.chunkIds[2]);
  assert.equal((await embedding.searchResearchCorpus({
    projectId: projectA.projectId,
    query: "project-beta-secret",
    config: null
  })).items.length, 0, "跨项目关键词也必须在 SQL 过滤层阻断");
  assert.equal((await embedding.searchResearchCorpus({
    projectId: projectA.projectId,
    corpusId: projectB.corpusId,
    query: "量子",
    config: null
  })).items.length, 0, "跨项目 corpusId 不能扩大查询范围");

  await t.test("ready 状态不代表向量可检索：维度漂移、空和畸形数据安全降级", async () => {
    const fixture = await createFixture("畸形候选", ["vector-fixture-keyword 的检索片段。"]);
    await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig, dependencies: { fetch: successfulFetch }
    });
    const where = drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[0]!);
    for (const broken of [
      { label: "服务维度漂移", dimensions: 2, embedding: [1, 0] },
      { label: "记录维度与数组长度不符", dimensions: 3, embedding: [1, 0] },
      { label: "空数组", dimensions: 3, embedding: [] },
      { label: "零向量", dimensions: 3, embedding: [0, 0, 0] },
      { label: "空值", dimensions: 3, embedding: null },
      { label: "对象", dimensions: 3, embedding: { values: [1, 0, 0] } },
      { label: "字符串分量", dimensions: 3, embedding: ["1", 0, 0] },
      { label: "空值分量", dimensions: 3, embedding: [null, 1, 0] },
      { label: "非正记录维度", dimensions: 0, embedding: [1, 0, 0] }
    ]) {
      await db.update(schema.researchChunkEmbeddings).set({
        dimensions: broken.dimensions, embedding: broken.embedding, status: "ready"
      }).where(where);
      const result = await embedding.searchResearchCorpus({
        projectId: fixture.projectId, query: "vector-fixture-keyword", config: testConfig,
        dependencies: { fetch: successfulFetch }
      });
      assert.equal(result.mode, "keyword_fallback", broken.label);
      assert.equal(result.degradedReason, "no_ready_embeddings", broken.label);
      assert.deepEqual(result.items.map((item) => item.chunkId), fixture.chunkIds, broken.label);
      assert.ok(result.items.every((item) => item.vectorRank === null), broken.label);
      const empty = await embedding.searchResearchCorpus({
        projectId: fixture.projectId, query: "unmatched-query-without-keywords", config: testConfig,
        dependencies: { fetch: successfulFetch }
      });
      assert.equal(empty.mode, "keyword_fallback", `${broken.label}无结果也不得标混合`);
      assert.equal(empty.degradedReason, "no_ready_embeddings");
      assert.deepEqual(empty.items, []);
      if (broken.label === "服务维度漂移") continue; // A valid older dimension is incompatible with this query, not malformed.
      let rebuildCalls = 0;
      const rebuilt = await embedding.embedAndPersistResearchChunks({
        projectId: fixture.projectId, config: testConfig,
        dependencies: { fetch: async (...args) => { rebuildCalls += 1; return successfulFetch(...args); } }
      });
      assert.equal(rebuildCalls, 1, `${broken.label}不能作为已完成向量复用`);
      assert.equal(rebuilt.embedded, 1);
      assert.equal(rebuilt.skipped, 0);
      const [repaired] = await db.select().from(schema.researchChunkEmbeddings).where(where);
      assert.equal(repaired?.status, "ready");
      assert.equal(repaired?.dimensions, 3);
      assert.deepEqual(repaired?.embedding, [0.8, 0.1, 0.1]);
    }
  });

  await t.test("无效查询向量不进入混合排序，畸形构建响应记录为失败", async () => {
    for (const vector of [[0, 0, 0], [], [null, 1, 0], ["1", 0, 0]]) {
      const result = await embedding.searchResearchCorpus({
        projectId: projectA.projectId, query: "量子", config: testConfig,
        dependencies: { fetch: async () => Response.json({ data: [{ index: 0, embedding: vector }] }) }
      });
      assert.equal(result.mode, "keyword_fallback");
      assert.equal(result.degradedReason, "bad_response");
      assert.equal(result.items[0]?.chunkId, projectA.chunkIds[0]);
      assert.ok(result.items.every((item) => item.vectorRank === null));
    }
    const fixture = await createFixture("零响应", ["zero-response-body-private"]);
    const result = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig,
      dependencies: { fetch: async () => Response.json({ data: [{ index: 0, embedding: [0, 0, 0] }] }) }
    });
    assert.equal(result.status, "partial");
    assert.equal(result.errorCategory, "bad_response");
    assert.equal(result.embedded, 0);
    assert.equal(result.failed, 1);
    const [row] = await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[0]!));
    assert.equal(row?.status, "failed");
    assert.equal(row?.embedding, null);
    assert.equal(row?.errorCode, "bad_response");
    assert.doesNotMatch(row?.errorMessage ?? "", /zero-response-body-private|integration-key|embedding\.test/);
  });

  await t.test("仅有效候选参加融合，极小和极大有限向量仍可稳定排序", async () => {
    const fixture = await createFixture("混合候选", ["valid-only-keyword", "corrupt-only-keyword"]);
    await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig, dependencies: { fetch: successfulFetch }
    });
    await db.update(schema.researchChunkEmbeddings).set({ embedding: [0, 0, 0] })
      .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[1]!));
    const mixed = await embedding.searchResearchCorpus({
      projectId: fixture.projectId, query: "corrupt-only-keyword", config: testConfig,
      dependencies: { fetch: successfulFetch }
    });
    assert.equal(mixed.mode, "hybrid");
    assert.equal(mixed.items.find((item) => item.chunkId === fixture.chunkIds[0])?.vectorRank, 1);
    assert.equal(mixed.items.find((item) => item.chunkId === fixture.chunkIds[1])?.vectorRank, null);
    assert.equal(mixed.items.find((item) => item.chunkId === fixture.chunkIds[1])?.keywordRank, 1);
    for (const magnitude of [1e-300, 1e300]) {
      await db.update(schema.researchChunkEmbeddings).set({ embedding: [magnitude, magnitude, 0] })
        .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[0]!));
      const extreme = await embedding.searchResearchCorpus({
        projectId: fixture.projectId, query: "no-keyword-match", config: testConfig,
        dependencies: { fetch: async () => Response.json({ data: [{ index: 0, embedding: [magnitude, magnitude, 0] }] }) }
      });
      assert.equal(extreme.mode, "hybrid");
      assert.deepEqual(extreme.items.map((item) => item.chunkId), [fixture.chunkIds[0]]);
      assert.equal(extreme.items[0]?.vectorRank, 1);
      assert.ok(Number.isFinite(extreme.items[0]?.score));
    }
  });

  await t.test("其他项目的有效向量不能参与检索或扩大 corpus 范围", async () => {
    await embedding.embedAndPersistResearchChunks({
      projectId: projectB.projectId, config: testConfig, dependencies: { fetch: successfulFetch }
    });
    const result = await embedding.searchResearchCorpus({
      projectId: projectA.projectId, query: "project-beta-secret", config: testConfig,
      dependencies: { fetch: successfulFetch }
    });
    assert.equal(result.mode, "hybrid");
    assert.ok(result.items.every((item) => projectA.chunkIds.includes(item.chunkId)));
    assert.ok(result.items.every((item) => !item.excerpt.includes("project-beta-secret")));
    let calls = 0;
    const outside = await embedding.searchResearchCorpus({
      projectId: projectA.projectId, corpusId: projectB.corpusId, query: "project-beta-secret", config: testConfig,
      dependencies: { fetch: async (...args) => { calls += 1; return successfulFetch(...args); } }
    });
    assert.equal(outside.mode, "keyword_fallback");
    assert.equal(outside.degradedReason, "no_ready_embeddings");
    assert.deepEqual(outside.items, []);
    assert.equal(calls, 0);
  });

  await t.test("更换同名模型 endpoint 后不复用旧向量，分批覆盖时检索空间隔离", async () => {
    const fixture = await createFixture("服务切换", ["endpoint-fixture-first", "endpoint-fixture-second"]);
    const changedConfig = { ...testConfig, baseUrl: "https://replacement-embedding.invalid/v1" };
    const previousHash = embedding.researchEmbeddingSpaceHash(testConfig);
    const currentHash = embedding.researchEmbeddingSpaceHash(changedConfig);
    await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig, dependencies: { fetch: successfulFetch }
    });
    const previousRows = await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId));
    let fetchCalls = 0;
    const newServiceFetch: typeof fetch = async (url, init) => {
      fetchCalls += 1;
      assert.equal(String(url), `${changedConfig.baseUrl}/embeddings`);
      const request = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: request.input.map((_, index) => ({ index, embedding: [0, 1, 0] })) });
    };
    const beforeBuild = await embedding.searchResearchCorpus({
      projectId: fixture.projectId, query: "endpoint-fixture-first", config: changedConfig,
      dependencies: { fetch: newServiceFetch }
    });
    assert.equal(beforeBuild.mode, "keyword_fallback");
    assert.equal(beforeBuild.degradedReason, "no_ready_embeddings");
    assert.equal(beforeBuild.items[0]?.vectorRank, null);
    assert.equal(fetchCalls, 0, "旧服务向量不能通过 ready probe");

    const partialBuild = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, chunkIds: [fixture.chunkIds[0]!], config: changedConfig,
      dependencies: { fetch: newServiceFetch }
    });
    assert.equal(partialBuild.embedded, 1);
    assert.equal(partialBuild.skipped, 0);
    assert.equal(fetchCalls, 1);
    const mixedRows = await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId));
    assert.equal(mixedRows.length, 2, "保留原唯一键，通过覆盖更新切换空间");
    assert.equal(mixedRows.find((row) => row.chunkId === fixture.chunkIds[0])?.id,
      previousRows.find((row) => row.chunkId === fixture.chunkIds[0])?.id);
    assert.equal(mixedRows.find((row) => row.chunkId === fixture.chunkIds[0])?.spaceHash, currentHash);
    assert.equal(mixedRows.find((row) => row.chunkId === fixture.chunkIds[1])?.spaceHash, previousHash);
    const currentSearch = await embedding.searchResearchCorpus({
      projectId: fixture.projectId, query: "unmatched-space-query", config: changedConfig,
      dependencies: { fetch: newServiceFetch }
    });
    assert.equal(currentSearch.mode, "hybrid");
    assert.deepEqual(currentSearch.items.map((item) => item.chunkId), [fixture.chunkIds[0]], "扫描不混入旧空间候选");
    const previousSearch = await embedding.searchResearchCorpus({
      projectId: fixture.projectId, query: "unmatched-space-query", config: testConfig,
      dependencies: { fetch: successfulFetch }
    });
    assert.deepEqual(previousSearch.items.map((item) => item.chunkId), [fixture.chunkIds[1]], "旧空间也不能读取新空间候选");

    const failedBuild = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, chunkIds: [fixture.chunkIds[1]!], config: changedConfig,
      dependencies: { fetch: async () => new Response("unavailable", { status: 503 }) }
    });
    assert.equal(failedBuild.failed, 1);
    const [failedRow] = await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[1]!));
    assert.equal(failedRow?.spaceHash, currentHash, "失败覆盖也必须更新空间身份");
    assert.equal(failedRow?.status, "failed");
    const repaired = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: changedConfig, dependencies: { fetch: newServiceFetch }
    });
    assert.equal(repaired.embedded, 1);
    assert.equal(repaired.skipped, 1);
    const replay = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: changedConfig,
      dependencies: { fetch: async () => { throw new Error("同一空间有效向量应复用"); } }
    });
    assert.equal(replay.skipped, 2);
  });

  await t.test("未记录空间哈希的历史 ready 行不可检索或复用，重建后补齐哈希", async () => {
    const fixture = await createFixture("历史向量", ["legacy-space-keyword"]);
    await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig, dependencies: { fetch: successfulFetch }
    });
    await db.update(schema.researchChunkEmbeddings).set({ spaceHash: null })
      .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[0]!));
    let fetchCalls = 0;
    const countedFetch: typeof fetch = async (...args) => { fetchCalls += 1; return successfulFetch(...args); };
    const result = await embedding.searchResearchCorpus({
      projectId: fixture.projectId, query: "legacy-space-keyword", config: testConfig, dependencies: { fetch: countedFetch }
    });
    assert.equal(result.mode, "keyword_fallback");
    assert.equal(result.degradedReason, "no_ready_embeddings");
    assert.equal(fetchCalls, 0);
    const rebuilt = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig, dependencies: { fetch: countedFetch }
    });
    assert.equal(rebuilt.embedded, 1);
    assert.equal(rebuilt.skipped, 0);
    assert.equal(fetchCalls, 1);
    const [row] = await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, fixture.chunkIds[0]!));
    assert.equal(row?.spaceHash, embedding.researchEmbeddingSpaceHash(testConfig));
  });

  await t.test("外发退避期间取消后不再请求、不落失败记录，并原样抛出控制异常", async () => {
    const fixture = await createFixture("退避取消", ["cancel-retry-private-first", "cancel-retry-private-second"]);
    const sentinel = new embedding.ResearchEmbeddingError("rate_limit", true);
    let cancelled = false;
    let fetchCalls = 0;
    let controlCalls = 0;
    let persistCalls = 0;
    await assert.rejects(embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: { ...testConfig, maxAttempts: 3 },
      beforeBatch: async () => { controlCalls += 1; if (cancelled) throw sentinel; },
      beforePersist: async () => { persistCalls += 1; },
      dependencies: {
        fetch: async () => { fetchCalls += 1; return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } }); },
        sleep: async () => { cancelled = true; }
      }
    }), (error: unknown) => error === sentinel);
    assert.equal(fetchCalls, 1);
    assert.equal(controlCalls, 2);
    assert.equal(persistCalls, 0, "控制异常不得进入成功或失败持久化事务");
    assert.equal((await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId))).length, 0);
  });

  await t.test("默认 embedding 先等项目锁，不抢占另一个来源事务所需的 chunk 锁", async () => {
    const fixture = await createFixture("项目锁顺序", ["lock-order-private-input"]);
    let writerConnectionId: number | undefined;
    let writerOutcome: Promise<{ ok: true; embedded: number } | { ok: false; error: unknown }> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
          .where(drizzle.eq(schema.researchProjects.id, fixture.projectId)).for("update");
        await tx.select({ id: schema.researchCorpusSources.id }).from(schema.researchCorpusSources)
          .where(drizzle.eq(schema.researchCorpusSources.id, fixture.corpusSourceId)).for("share");
        writerOutcome = embedding.embedAndPersistResearchChunks({
          projectId: fixture.projectId, config: testConfig, dependencies: { fetch: successfulFetch },
          beforePersist: async (writerTx) => {
            const [connection] = await writerTx.select({ id: drizzle.sql<number>`connection_id()`.mapWith(Number) })
              .from(drizzle.sql`dual`);
            writerConnectionId = connection!.id;
          }
        }).then((result) => ({ ok: true as const, embedded: result.embedded }), (error: unknown) => ({ ok: false as const, error }));
        const deadline = Date.now() + 3_000;
        let waitingForLock = false;
        while (Date.now() < deadline) {
          if (writerConnectionId !== undefined) {
            const [processes] = await pool.query("SHOW FULL PROCESSLIST");
            const writer = (processes as Array<{ Id: number; Info: string | null }>)
              .find((process) => process.Id === writerConnectionId);
            if (writer?.Info && /for update/i.test(writer.Info)) { waitingForLock = true; break; }
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(waitingForLock, "并发向量事务必须已进入等待锁的 SQL，避免靠调度时序偶然通过");
        // A chunk-first writer would hold this row while waiting for our source lock.
        const chunks = await tx.select({ id: schema.researchSourceChunks.id }).from(schema.researchSourceChunks)
          .where(drizzle.eq(schema.researchSourceChunks.id, fixture.chunkIds[0]!)).for("update", { noWait: true });
        assert.equal(chunks.length, 1);
      });
    } finally {
      if (writerOutcome) {
        const outcome = await writerOutcome;
        if (!outcome.ok) throw outcome.error;
        assert.equal(outcome.embedded, 1);
      }
    }
  });

  await t.test("每批调用和事务起点执行 hook，beforeBatch 拒绝保留原异常且不调用服务", async () => {
    const fixture = await createFixture("批次钩子", ["first-batch", "second-batch", "third-batch"]);
    const events: string[] = [];
    const sentinel = new Error("lease-lost-before-dispatch");
    await assert.rejects(embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig,
      beforeBatch: async () => { throw sentinel; },
      dependencies: { fetch: async (...args) => { events.push("fetch"); return successfulFetch(...args); } }
    }), (error: unknown) => error === sentinel);
    assert.deepEqual(events, []);
    assert.equal((await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId))).length, 0);
    const result = await embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: testConfig,
      beforeBatch: async () => { events.push("beforeBatch"); },
      beforePersist: async (tx) => {
        events.push("beforePersist");
        const persisted = await tx.select().from(schema.researchChunkEmbeddings)
          .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId));
        assert.equal(persisted.length, events.length === 3 ? 0 : 2, "hook 应在本事务写入之前执行");
      },
      dependencies: { fetch: async (...args) => { events.push("fetch"); return successfulFetch(...args); } }
    });
    assert.equal(result.embedded, 3);
    assert.deepEqual(events, ["beforeBatch", "fetch", "beforePersist", "beforeBatch", "fetch", "beforePersist"]);
  });

  for (const upstreamFails of [false, true]) {
    await t.test(`${upstreamFails ? "失败" : "成功"}持久化 hook 异常原样抛出且事务回滚，不补写失败记录`, async () => {
      const fixture = await createFixture(`事务拒绝-${upstreamFails}`, ["fenced-input"]);
      const sentinel = new embedding.ResearchEmbeddingError("auth", false);
      let hookCalls = 0;
      await assert.rejects(embedding.embedAndPersistResearchChunks({
        projectId: fixture.projectId, config: testConfig,
        beforePersist: async (tx) => {
          hookCalls += 1;
          await tx.update(schema.researchCorpusSources).set({ editionLabel: "must-rollback" })
            .where(drizzle.eq(schema.researchCorpusSources.id, fixture.corpusSourceId));
          throw sentinel;
        },
        dependencies: { fetch: upstreamFails ? async () => new Response("provider-failed", { status: 503 }) : successfulFetch }
      }), (error: unknown) => error === sentinel);
      assert.equal(hookCalls, 1, "不能把 fence 异常归类为上游错误并再次进入失败事务");
      assert.equal((await db.select().from(schema.researchChunkEmbeddings)
        .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId))).length, 0);
      const [source] = await db.select().from(schema.researchCorpusSources)
        .where(drizzle.eq(schema.researchCorpusSources.id, fixture.corpusSourceId));
      assert.equal(source?.editionLabel, null, "hook 必须与向量写入使用同一可回滚事务");
    });
  }

  await t.test("后续 batch 的 fence 拒绝不覆盖已提交向量、不补写未执行批次", async () => {
    const fixture = await createFixture("中途拒绝", ["committed-first", "rejected-second", "unstarted-third"]);
    let persistCalls = 0;
    let fetchCalls = 0;
    const sentinel = { reason: "lease-lost-on-second-batch" };
    await assert.rejects(embedding.embedAndPersistResearchChunks({
      projectId: fixture.projectId, config: { ...testConfig, batchSize: 1 },
      beforePersist: async () => { if (++persistCalls === 2) throw sentinel; },
      dependencies: { fetch: async (...args) => { fetchCalls += 1; return successfulFetch(...args); } }
    }), (error: unknown) => error === sentinel);
    assert.equal(persistCalls, 2);
    assert.equal(fetchCalls, 2);
    const rows = await db.select().from(schema.researchChunkEmbeddings)
      .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId));
    assert.deepEqual(rows.map((row) => ({ chunkId: row.chunkId, status: row.status })), [
      { chunkId: fixture.chunkIds[0], status: "ready" }
    ]);
  });

  for (const change of ["source", "head", "chunk", "job"] as const) {
    for (const upstreamFails of [false, true]) {
      await t.test(`上游响应前 ${change} 状态变化阻止${upstreamFails ? "失败" : "成功"}写入`, async () => {
        const fixture = await createFixture(`状态变化-${change}-${upstreamFails}`, ["source-race-input"]);
        await assert.rejects(embedding.embedAndPersistResearchChunks({
          projectId: fixture.projectId, config: testConfig,
          dependencies: { fetch: async (...args) => {
            if (change === "source") {
              await db.update(schema.researchCorpusSources).set({ status: "revoked" })
                .where(drizzle.eq(schema.researchCorpusSources.id, fixture.corpusSourceId));
            } else if (change === "head") {
              await db.delete(schema.researchCorpusSourceHeads)
                .where(drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, fixture.corpusSourceId));
            } else if (change === "chunk") {
              await db.update(schema.researchSourceChunks).set({ status: "invalidated" })
                .where(drizzle.eq(schema.researchSourceChunks.id, fixture.chunkIds[0]!));
            } else {
              await db.update(schema.researchIngestionJobs).set({ status: "cancelled" })
                .where(drizzle.eq(schema.researchIngestionJobs.id, fixture.ingestionJobId));
            }
            return upstreamFails ? new Response("provider-failed", { status: 503 }) : successfulFetch(...args);
          } }
        }), /科研语料来源状态已变化/);
        assert.equal((await db.select().from(schema.researchChunkEmbeddings)
          .where(drizzle.eq(schema.researchChunkEmbeddings.projectId, fixture.projectId))).length, 0);
      });
    }
  }

  const failedContent = "新增向量失败后必须可以重建。";
  const [newChunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(), projectId: projectA.projectId, corpusSourceId: projectA.corpusSourceId,
    snapshotId: projectA.snapshotId, ingestionJobId: projectA.ingestionJobId, parserVersionId: projectA.parserVersionId,
    chunkKey: sha256("rebuild-chunk"), ordinal: 4, strategy: "fixture", strategyVersion: "v1",
    content: failedContent, contentHash: sha256(failedContent)
  });
  const rebuildChunkId = Number(newChunkInsert.insertId);
  const failed = await embedding.embedAndPersistResearchChunks({
    projectId: projectA.projectId,
    chunkIds: [rebuildChunkId],
    config: testConfig,
    dependencies: { fetch: async () => new Response("upstream echoed secret body", { status: 503 }) }
  });
  assert.equal(failed.status, "partial");
  assert.equal(failed.failed, 1);
  assert.equal(failed.errorCategory, "server_error");
  const [failedRow] = await db.select().from(schema.researchChunkEmbeddings)
    .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, rebuildChunkId));
  assert.equal(failedRow?.status, "failed");
  assert.equal(failedRow?.spaceHash, embedding.researchEmbeddingSpaceHash(testConfig));
  assert.equal(failedRow?.embedding, null);
  assert.doesNotMatch(failedRow?.errorMessage ?? "", /secret body|新增向量失败/);

  const rebuilt = await embedding.embedAndPersistResearchChunks({
    projectId: projectA.projectId,
    chunkIds: [rebuildChunkId],
    config: testConfig,
    dependencies: { fetch: successfulFetch }
  });
  assert.equal(rebuilt.status, "completed");
  assert.equal(rebuilt.embedded, 1);
  const [readyAgain] = await db.select().from(schema.researchChunkEmbeddings)
    .where(drizzle.eq(schema.researchChunkEmbeddings.chunkId, rebuildChunkId));
  assert.equal(readyAgain?.status, "ready");
  assert.equal(readyAgain?.dimensions, 3);
  assert.ok(Array.isArray(readyAgain?.embedding));

  const replacementContent = "head-v2-only 新解析代唯一可见。";
  const [replacementJobInsert] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId: projectA.projectId, corpusId: projectA.corpusId,
    corpusSourceId: projectA.corpusSourceId, snapshotId: projectA.snapshotId,
    parserVersionId: projectA.parserVersionId, requestKey: randomUUID(),
    inputHash: sha256("replacement-generation"), createdBy,
    status: "completed", phase: "finalize", completedAt: new Date()
  });
  const replacementJobId = Number(replacementJobInsert.insertId);
  const [replacementChunkInsert] = await db.insert(schema.researchSourceChunks).values({
    publicId: randomUUID(), projectId: projectA.projectId, corpusSourceId: projectA.corpusSourceId,
    snapshotId: projectA.snapshotId, ingestionJobId: replacementJobId, parserVersionId: projectA.parserVersionId,
    chunkKey: sha256("replacement-chunk"), ordinal: 0, strategy: "fixture", strategyVersion: "v2",
    content: replacementContent, contentHash: sha256(replacementContent), status: "active"
  });
  const replacementChunkId = Number(replacementChunkInsert.insertId);
  await db.update(schema.researchCorpusSourceHeads).set({
    ingestionJobId: replacementJobId,
    snapshotId: projectA.snapshotId,
    generation: drizzle.sql`${schema.researchCorpusSourceHeads.generation} + 1`,
    activatedAt: new Date()
  }).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectA.projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, projectA.corpusSourceId)
  ));

  const oldGenerationEmbedding = await embedding.embedAndPersistResearchChunks({
    projectId: projectA.projectId,
    ingestionJobId: projectA.ingestionJobId,
    config: testConfig,
    dependencies: { fetch: async () => { throw new Error("旧完成代不得再次调用向量服务"); } }
  });
  assert.equal(oldGenerationEmbedding.selected, 0, "显式传入旧 completed job 也不能绕过活动 head");
  const replacementEmbedding = await embedding.embedAndPersistResearchChunks({
    projectId: projectA.projectId,
    config: testConfig,
    dependencies: { fetch: successfulFetch }
  });
  assert.equal(replacementEmbedding.selected, 1);
  assert.equal(replacementEmbedding.embedded, 1);
  const oldChunksStillActive = await db.select({ id: schema.researchSourceChunks.id })
    .from(schema.researchSourceChunks).where(drizzle.and(
      drizzle.eq(schema.researchSourceChunks.ingestionJobId, projectA.ingestionJobId),
      drizzle.eq(schema.researchSourceChunks.status, "active")
    ));
  assert.ok(oldChunksStillActive.length > 0, "测试必须证明隔离来自 head，而不是把旧 chunk 标成 invalidated");
  const oldSearch = await embedding.searchResearchCorpus({
    projectId: projectA.projectId,
    corpusId: projectA.corpusId,
    query: "Evidence-42 checkpoint",
    config: null
  });
  assert.equal(oldSearch.items.length, 0, "旧 completed generation 的 active chunk 不得泄漏到关键词检索");
  const replacementSearch = await embedding.searchResearchCorpus({
    projectId: projectA.projectId,
    corpusId: projectA.corpusId,
    query: "head-v2-only",
    config: null
  });
  assert.deepEqual(replacementSearch.items.map((item) => item.chunkId), [replacementChunkId]);
});
