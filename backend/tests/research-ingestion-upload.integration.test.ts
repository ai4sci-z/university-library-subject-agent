import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import type { ResearchIngestionUploadDependencies } from "../src/api/research-ingestion-upload.ts";
import type { PreparedResearchObject, StoredResearchObject } from "../src/lib/research-object-store.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";
import { researchIngestionFormatFixtures } from "./fixtures/research-ingestion-formats.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const uploadFailureMessage = "文件上传暂未完成，请重新上传同一文件；如持续失败请联系管理员";

function privateUploadFault(sentinel: string) {
  return Object.assign(new Error(sentinel), {
    sql: `synthetic SQL ${sentinel}`,
    params: [sentinel],
    path: `/synthetic-private-directory/${sentinel}`,
    cause: new Error(`synthetic cause ${sentinel}`)
  });
}

async function permanentInventory(root: string) {
  const inventory: { key: string; byteSize: number; sha256: string }[] = [];
  async function visit(key: string) {
    let entries;
    try {
      entries = await readdir(join(root, key), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && key === "sha256") return;
      throw error;
    }
    for (const entry of entries) {
      const child = join(key, entry.name);
      if (entry.isDirectory()) await visit(child);
      else {
        assert.ok(entry.isFile(), "永久对象必须是普通文件");
        const bytes = await readFile(join(root, child));
        inventory.push({ key: child, byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
  }
  await visit("sha256");
  return inventory.sort((a, b) => a.key.localeCompare(b.key));
}

test("原始二进制上传具备认证、ACL、幂等、内容寻址和可见失败闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "研究文件上传集成测试只能运行在隔离库");
  const priorKeys = { LLM_API_KEY: process.env.LLM_API_KEY, SILICONFLOW_API_KEY: process.env.SILICONFLOW_API_KEY,
    RESEARCH_EMBED_BASE_URL: process.env.RESEARCH_EMBED_BASE_URL, RESEARCH_EMBED_API_KEY: process.env.RESEARCH_EMBED_API_KEY };
  process.env.RESEARCH_EMBED_BASE_URL = "";
  process.env.RESEARCH_EMBED_API_KEY = "";
  process.env.LLM_API_KEY = "";
  process.env.SILICONFLOW_API_KEY = "";
  const priorFetch = globalThis.fetch;
  let externalFetchCalls = 0;
  globalThis.fetch = async () => { externalFetchCalls += 1; throw new Error("Corpus integration must stay offline"); };
  t.after(() => {
    globalThis.fetch = priorFetch;
    for (const [key, value] of Object.entries(priorKeys)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(externalFetchCalls, 0, "上传、解析和关键词检索不得调用外部模型");
  });
  const objectRoot = await mkdtemp(join(tmpdir(), "research-upload-store-test-"));
  const previousObjectRoot = process.env.RESEARCH_OBJECT_STORE_DIR;
  process.env.RESEARCH_OBJECT_STORE_DIR = objectRoot;
  const [uploadApi, security, { appRouter }, auth, { db, pool }, schema, drizzle, worker, objectStore, ingestionStore] = await Promise.all([
    import("../src/api/research-ingestion-upload.ts"),
    import("../src/middleware/security.ts"),
    import("../src/api/root.ts"),
    import("../src/api/auth.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-ingestion-worker.ts"),
    import("../src/lib/research-object-store.ts"),
    import("../src/lib/research-ingestion-store.ts")
  ]);
  const makeApp = (overrides?: Partial<ResearchIngestionUploadDependencies>) => {
    const app = new Hono();
    app.use("/api/research-ingestions/upload", security.bodyLimit(uploadApi.MAX_RESEARCH_UPLOAD_BYTES));
    app.post("/api/research-ingestions/upload", overrides
      ? uploadApi.createUploadResearchIngestion(overrides) : uploadApi.uploadResearchIngestion);
    app.onError((error, c) => {
      console.error(error);
      return c.json({ ok: false, message: "服务器处理请求失败" }, 500);
    });
    return app;
  };
  const app = makeApp();
  const trackPreparation = (publish?: (prepared: PreparedResearchObject) => Promise<StoredResearchObject>) => {
    const paths: string[] = [];
    let publishCalls = 0;
    return {
      get publishCalls() { return publishCalls; },
      async prepareObject(input: Parameters<ResearchIngestionUploadDependencies["prepareObject"]>[0]) {
        paths.push(input.sourcePath);
        const prepared = await new objectStore.LocalResearchObjectStore(objectRoot).prepareFile(input);
        return { ...prepared, publish: async () => {
          publishCalls += 1;
          return publish ? publish(prepared) : prepared.publish();
        } };
      },
      async assertClean() {
        assert.ok(paths.length > 0, "故障请求必须经过真实 prepare");
        for (const path of paths) {
          await assert.rejects(access(path), { code: "ENOENT" });
          await assert.rejects(access(dirname(path)), { code: "ENOENT" });
        }
      }
    };
  };
  const marker = randomUUID();
  const ownerId = 985_001;
  const reviewerId = 985_002;
  const projectIds: number[] = [];
  const ownerCaller = appRouter.createCaller({
    user: { id: ownerId, name: "上传测试所有者", role: "user" },
    authMethod: "local", requestId: marker, clientAddressHash: "research-upload-test"
  });
  const ownerToken = await auth.signToken(ownerId, "user", "上传测试所有者");
  const reviewerToken = await auth.signToken(reviewerId, "user", "上传测试审阅者");

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.researchChunkEmbeddings).where(drizzle.inArray(schema.researchChunkEmbeddings.projectId, projectIds));
        await db.delete(schema.researchSourceChunks).where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
        await db.update(schema.researchParsedBlocks).set({ parentBlockId: null })
          .where(drizzle.inArray(schema.researchParsedBlocks.projectId, projectIds));
        await db.delete(schema.researchParsedBlocks).where(drizzle.inArray(schema.researchParsedBlocks.projectId, projectIds));
        await db.delete(schema.researchCorpusSourceHeads).where(drizzle.inArray(schema.researchCorpusSourceHeads.projectId, projectIds));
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
      await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
    } finally {
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, [ownerId, reviewerId]));
      await removeResearchTestUsers([ownerId, reviewerId]);
      await pool.end();
      if (previousObjectRoot === undefined) delete process.env.RESEARCH_OBJECT_STORE_DIR;
      else process.env.RESEARCH_OBJECT_STORE_DIR = previousObjectRoot;
      await rm(objectRoot, { recursive: true, force: true });
    }
  });

  await seedResearchTestUsers([{ id: ownerId }, { id: reviewerId }]);
  await db.insert(schema.localUsers).values([
    {
      userId: ownerId,
      username: `upload-owner-${marker}`,
      displayName: "上传测试所有者",
      email: `upload-owner-${marker}@example.invalid`,
      role: "user",
      passwordHash: "integration-test-not-a-login-secret",
      sessionVersion: 1,
      status: "active",
      emailVerifiedAt: new Date()
    },
    {
      userId: reviewerId,
      username: `upload-reviewer-${marker}`,
      displayName: "上传测试审阅者",
      email: `upload-reviewer-${marker}@example.invalid`,
      role: "user",
      passwordHash: "integration-test-not-a-login-secret",
      sessionVersion: 1,
      status: "active",
      emailVerifiedAt: new Date()
    }
  ]);
  const project = await ownerCaller.researchProjects.create({ title: `二进制上传-${marker}` });
  projectIds.push(project.id);
  const corpus = await ownerCaller.researchCorpora.create({ projectId: project.id, name: "上传语料库" });
  await db.insert(schema.projectMembers).values({ projectId: project.id, userId: reviewerId, role: "reviewer" });

  const endpoint = `http://localhost/api/research-ingestions/upload?projectId=${project.id}&corpusId=${corpus.id}`;
  const request = (options: {
    corpusId?: number;
    token?: string;
    body?: Buffer;
    filename?: string;
    mime?: string;
    requestKey?: string;
    licenseConfirmed?: string;
    contentLength?: string;
  }, targetApp = app) => {
    const body = options.body;
    const headers = new Headers();
    headers.set("x-request-id", marker);
    if (options.token) headers.set("x-local-auth-token", options.token);
    if (options.filename !== undefined) headers.set("x-file-name", options.filename);
    if (options.mime !== undefined) headers.set("content-type", options.mime);
    if (options.requestKey !== undefined) headers.set("x-idempotency-key", options.requestKey);
    if (options.licenseConfirmed !== undefined) headers.set("x-license-confirmed", options.licenseConfirmed);
    if (options.contentLength !== undefined) headers.set("content-length", options.contentLength);
    const target = new URL(endpoint);
    if (options.corpusId !== undefined) target.searchParams.set("corpusId", String(options.corpusId));
    return targetApp.request(target.toString(), {
      method: "POST",
      headers,
      ...(body ? { body: new Uint8Array(body) } : {})
    });
  };
  const markdown = Buffer.from("# 摄取恢复\n\n原始快照不可变，派生 chunk 可以重建。", "utf8");
  const baseHeaders = {
    token: ownerToken,
    filename: encodeURIComponent("研究笔记.md"),
    mime: "text/markdown",
    licenseConfirmed: "true"
  };

  assert.equal((await request({ ...baseHeaders, token: undefined, requestKey: randomUUID(), body: markdown, contentLength: String(markdown.length) })).status, 401);
  assert.equal((await request({ ...baseHeaders, token: reviewerToken, requestKey: randomUUID(), body: markdown, contentLength: String(markdown.length) })).status, 403);
  assert.equal((await request({ ...baseHeaders, requestKey: randomUUID(), body: markdown, contentLength: undefined })).status, 411);
  assert.equal((await request({ ...baseHeaders, requestKey: randomUUID(), body: undefined, contentLength: String(uploadApi.MAX_RESEARCH_UPLOAD_BYTES + 1) })).status, 413);
  assert.equal((await request({ ...baseHeaders, filename: "%E0%A4", requestKey: randomUUID(), body: markdown, contentLength: String(markdown.length) })).status, 400);
  assert.equal((await request({ ...baseHeaders, licenseConfirmed: "false", requestKey: randomUUID(), body: markdown, contentLength: String(markdown.length) })).status, 400);
  assert.equal((await request({ ...baseHeaders, requestKey: randomUUID(), body: markdown, contentLength: String(markdown.length + 1) })).status, 400);
  const mismatch = await request({
    ...baseHeaders,
    filename: encodeURIComponent("伪装.pdf"),
    mime: "application/pdf",
    requestKey: randomUUID(),
    body: markdown,
    contentLength: String(markdown.length)
  });
  assert.equal(mismatch.status, 400, "扩展名、声明 MIME 与 magic 不一致必须拒绝");

  const requestKey = randomUUID();
  const uploadedResponse = await request({ ...baseHeaders, requestKey, body: markdown, contentLength: String(markdown.length) });
  assert.equal(uploadedResponse.status, 202);
  const uploaded = await uploadedResponse.json() as {
    ok: boolean;
    corpusSourceId: number;
    job: { id: number; publicId: string; status: string; version: number };
    idempotent: boolean;
    deduplicated: boolean;
  };
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.job.status, "queued");
  assert.match(uploaded.job.publicId, /^[0-9a-f-]{36}$/);
  assert.equal(uploaded.idempotent, false);
  const workerResult = await worker.runOneResearchIngestionJob({
    owner: "upload-integration-worker",
    objectStore: new objectStore.LocalResearchObjectStore(objectRoot)
  });
  const [workerDiagnostic] = await db.select({ status: schema.researchIngestionJobs.status,
    phase: schema.researchIngestionJobs.phase, errorCode: schema.researchIngestionJobs.errorCode,
    errorMessage: schema.researchIngestionJobs.errorMessage }).from(schema.researchIngestionJobs)
    .where(drizzle.eq(schema.researchIngestionJobs.id, uploaded.job.id)).limit(1);
  assert.equal(workerResult, "completed", JSON.stringify(workerDiagnostic));
  const completed = await ownerCaller.researchCorpora.ingestions.byId({ projectId: project.id, ingestionId: uploaded.job.id });
  assert.equal(completed.status, "completed");
  assert.ok(completed.processedBlocks > 0);
  assert.ok(completed.processedChunks > 0);

  const replayResponse = await request({ ...baseHeaders, requestKey, body: markdown, contentLength: String(markdown.length) });
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json() as typeof uploaded;
  assert.equal(replay.job.id, uploaded.job.id);
  assert.equal(replay.idempotent, true);
  const deduplicatedResponse = await request({ ...baseHeaders, requestKey: randomUUID(), body: markdown, contentLength: String(markdown.length) });
  assert.equal(deduplicatedResponse.status, 200);
  const deduplicated = await deduplicatedResponse.json() as typeof uploaded;
  assert.equal(deduplicated.job.id, uploaded.job.id, "相同内容与解析版本不能重复创建计费作业");
  assert.equal(deduplicated.deduplicated, true);

  const changed = Buffer.from("# 不同文件\n\n同一请求号不得复用。", "utf8");
  const beforeConflict = await permanentInventory(objectRoot);
  const conflict = await request({
    ...baseHeaders,
    requestKey,
    body: changed,
    contentLength: String(changed.length)
  });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json() as { message: string }).message, /同一上传请求号/);
  assert.deepEqual(await permanentInventory(objectRoot), beforeConflict, "冲突请求不能留下未登记的永久对象");

  const pdf = Buffer.from("%PDF-1.4\nsynthetic unsupported fixture\n%%EOF", "ascii");
  const pdfResponse = await request({
    ...baseHeaders,
    filename: encodeURIComponent("待适配论文.pdf"),
    mime: "application/pdf",
    requestKey: randomUUID(),
    body: pdf,
    contentLength: String(pdf.length)
  });
  assert.equal(pdfResponse.status, 202, "PDF 原始对象可以安全入库并由异步解析器校验");
  const pdfUpload = await pdfResponse.json() as typeof uploaded;
  assert.equal(await worker.runOneResearchIngestionJob({
    owner: "upload-pdf-worker",
    objectStore: new objectStore.LocalResearchObjectStore(objectRoot)
  }), "failed");
  const failedPdf = await ownerCaller.researchCorpora.ingestions.byId({ projectId: project.id, ingestionId: pdfUpload.job.id });
  assert.equal(failedPdf.status, "failed");
  assert.equal(Object.hasOwn(failedPdf, "errorCode"), false, "浏览器不得读取 worker 内部错误码");
  assert.equal(Object.hasOwn(failedPdf, "leaseOwner"), false, "浏览器不得读取 worker 租约持有者");
  assert.match(failedPdf.errorMessage ?? "", /损坏|格式不完整/);

  const [counts] = await db.select({
    objects: drizzle.countDistinct(schema.researchSourceObjects.id),
    sources: drizzle.countDistinct(schema.researchSources.id),
    corpusSources: drizzle.countDistinct(schema.researchCorpusSources.id),
    jobs: drizzle.countDistinct(schema.researchIngestionJobs.id)
  }).from(schema.researchSourceObjects)
    .leftJoin(schema.researchSources, drizzle.eq(schema.researchSources.projectId, schema.researchSourceObjects.projectId))
    .leftJoin(schema.researchCorpusSources, drizzle.eq(schema.researchCorpusSources.projectId, schema.researchSourceObjects.projectId))
    .leftJoin(schema.researchIngestionJobs, drizzle.eq(schema.researchIngestionJobs.projectId, schema.researchSourceObjects.projectId))
    .where(drizzle.eq(schema.researchSourceObjects.projectId, project.id));
  assert.equal(Number(counts?.objects), 2, "Markdown 重放和不同请求号去重后只能保留一个对象，另加一个 PDF");
  assert.equal(Number(counts?.sources), 2);
  assert.equal(Number(counts?.corpusSources), 2);
  assert.equal(Number(counts?.jobs), 2);
  const audits = await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.requestId, marker));
  assert.equal(audits.filter((row) => row.action === "research_ingestion.upload").length, 2, "幂等重放与内容去重不能重复写上传审计");
  assert.ok(!JSON.stringify(audits).includes("原始快照不可变"), "审计不得保存文件正文");

  for (const fixture of researchIngestionFormatFixtures()) {
    await t.test(`${fixture.name}: HTTP upload -> MySQL format -> parser -> public source API`, async () => {
      const response = await request({
        ...baseHeaders, filename: encodeURIComponent(fixture.name), mime: fixture.mimeType,
        requestKey: randomUUID(), body: fixture.buffer, contentLength: String(fixture.buffer.length)
      });
      assert.equal(response.status, 202);
      const result = await response.json() as typeof uploaded;
      assert.equal(await worker.runOneResearchIngestionJob({
        owner: `format-worker-${fixture.detectedFormat}`, objectStore: new objectStore.LocalResearchObjectStore(objectRoot)
      }), "completed");
      const sourceList = await ownerCaller.researchCorpora.sources.list({ projectId: project.id, corpusId: corpus.id });
      const source = sourceList.items.find((item) => item.id === result.corpusSourceId);
      assert.ok(source);
      assert.equal(source.status, "ready");
      assert.equal(source.originalFilename, fixture.name);
      assert.equal(source.mediaType, fixture.mimeType);
      assert.equal(source.detectedFormat, fixture.detectedFormat);
      assert.equal(Number(source.byteSize), fixture.buffer.length);
      assert.equal(Object.hasOwn(source, "storageKey"), false);
      const [persisted] = await db.select().from(schema.researchSourceObjects)
        .where(drizzle.eq(schema.researchSourceObjects.id, source.objectId));
      assert.equal(persisted?.mediaType, fixture.mimeType);
      assert.equal(persisted?.detectedFormat, fixture.detectedFormat);
      assert.equal(persisted?.sha256, createHash("sha256").update(fixture.buffer).digest("hex"));
      assert.deepEqual(await new objectStore.LocalResearchObjectStore(objectRoot).read(persisted!.storageKey), fixture.buffer);
      const [snapshot] = await db.select().from(schema.sourceSnapshots).where(drizzle.eq(schema.sourceSnapshots.id, source.snapshotId));
      assert.equal(snapshot?.objectId, source.objectId);
      assert.equal(snapshot?.contentHash, persisted?.sha256);
      assert.equal((snapshot?.rawPayload as { mediaType: string }).mediaType, fixture.mimeType);
      const blocks = await ownerCaller.researchCorpora.blocks.sample({
        projectId: project.id, corpusSourceId: source.id, ingestionId: result.job.id, afterOrdinal: -1, limit: 50
      });
      assert.ok(blocks.items.some((block) => block.content.includes(fixture.expectedText)));
      if (fixture.sourceKind === "pdf") assert.ok(blocks.items.every((block) => block.pageStart === 1));
      if (fixture.mimeType === "text/plain") assert.equal(blocks.items[0]?.content, "# Literal TXT heading");
      if (fixture.mimeType === "text/markdown") assert.equal(blocks.items[0]?.blockKind, "heading");
      if (fixture.sourceKind === "docx") {
        const paragraph = blocks.items.find((block) => block.content === fixture.expectedText);
        assert.ok((paragraph?.sectionPath as string[]).includes("Methods"));
        const relations = paragraph?.relations as { locator: { paragraphStart: number; sourceKind: string } };
        assert.equal(relations.locator.sourceKind, "docx");
        assert.ok(relations.locator.paragraphStart > 0);
      }
      const search = await ownerCaller.researchCorpora.chunks.search({
        projectId: project.id, corpusId: corpus.id, query: fixture.expectedText, limit: 10
      });
      assert.equal(search.mode, "keyword_fallback");
      assert.ok(search.items.some((chunk) => chunk.snapshotId === source.snapshotId && chunk.excerpt.includes(fixture.expectedText)));
    });
  }

  await t.test("identical bytes cannot silently reuse a different format and parser interpretation", async () => {
    const before = await ownerCaller.researchCorpora.sources.list({ projectId: project.id, corpusId: corpus.id });
    for (const key of [requestKey, randomUUID()]) {
      const response = await request({
        ...baseHeaders, filename: "same-bytes.txt", mime: "text/plain", requestKey: key,
        body: markdown, contentLength: String(markdown.length)
      });
      assert.equal(response.status, 409, "Markdown 改成 TXT 必须明确报告格式冲突，不能返回 Markdown 的成功复用结果");
      assert.match((await response.json() as { message: string }).message, /格式/);
    }
    const textFixture = researchIngestionFormatFixtures()[0]!;
    const reverse = await request({
      ...baseHeaders, filename: "same-text.md", mime: "text/markdown", requestKey: randomUUID(),
      body: textFixture.buffer, contentLength: String(textFixture.buffer.length)
    });
    assert.equal(reverse.status, 409, "TXT 改成 Markdown 同样不能沿用 TXT 解析结果");
    const after = await ownerCaller.researchCorpora.sources.list({ projectId: project.id, corpusId: corpus.id });
    assert.deepEqual(after, before, "格式冲突不能改写已有来源格式或增加来源");
    const renamed = await request({
      ...baseHeaders, filename: "same-format-renamed.markdown", requestKey: randomUUID(),
      body: markdown, contentLength: String(markdown.length)
    });
    assert.equal(renamed.status, 200, "同一格式仅改名仍可安全去重");
    assert.equal((await renamed.json() as typeof uploaded).job.id, uploaded.job.id);
  });

  await t.test("concurrent first uploads across corpora serialize before TXT/Markdown format reuse", async () => {
    const secondCorpus = await ownerCaller.researchCorpora.create({ projectId: project.id, name: "并发格式语料库" });
    const bytes = Buffer.from(`# Concurrent format ${marker}\n\nThe winning validated format must remain immutable.\n`);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const variants = [
      { filename: "concurrent-first.txt", mime: "text/plain", format: "text", corpusId: corpus.id },
      { filename: "concurrent-first.md", mime: "text/markdown", format: "markdown", corpusId: secondCorpus.id }
    ];
    const responses = await Promise.all(variants.map((variant) => request({
      ...baseHeaders, filename: variant.filename, mime: variant.mime, corpusId: variant.corpusId,
      requestKey: randomUUID(), body: bytes, contentLength: String(bytes.length)
    })));
    assert.deepEqual(responses.map((response) => response.status).sort(), [202, 409]);
    const winnerIndex = responses.findIndex((response) => response.status === 202);
    const winner = variants[winnerIndex]!;
    const uploaded = await responses[winnerIndex]!.json() as {
      corpusSourceId: number; job: { id: number }
    };
    const rejected = await responses[1 - winnerIndex]!.json() as { message: string };
    assert.match(rejected.message, /格式/);
    const objects = await db.select().from(schema.researchSourceObjects).where(drizzle.and(
      drizzle.eq(schema.researchSourceObjects.projectId, project.id),
      drizzle.eq(schema.researchSourceObjects.sha256, hash)
    ));
    assert.equal(objects.length, 1);
    assert.equal(objects[0]!.mediaType, winner.mime);
    assert.equal(objects[0]!.detectedFormat, winner.format);
    assert.equal(objects[0]!.originalFilename, winner.filename);
    const jobs = await db.select().from(schema.researchIngestionJobs)
      .where(drizzle.eq(schema.researchIngestionJobs.corpusSourceId, uploaded.corpusSourceId));
    assert.equal(jobs.length, 1, "并发格式冲突不能留下第二个摄取任务");
    assert.equal(jobs[0]!.corpusId, winner.corpusId);
    assert.equal(await worker.runOneResearchIngestionJob({
      owner: "concurrent-format-worker", objectStore: new objectStore.LocalResearchObjectStore(objectRoot)
    }), "completed");
    const blocks = await ownerCaller.researchCorpora.blocks.sample({
      projectId: project.id, corpusSourceId: uploaded.corpusSourceId, ingestionId: uploaded.job.id, limit: 10
    });
    assert.equal(blocks.items[0]?.blockKind, winner.format === "markdown" ? "heading" : "paragraph");
    assert.equal(blocks.items[0]?.content, `${winner.format === "markdown" ? "" : "# "}Concurrent format ${marker}`);
  });

  for (const fault of [
    { name: "registration failure", status: 500, message: uploadFailureMessage, error: privateUploadFault("synthetic-registration-private-detail") },
    { name: "registration forbidden", status: 403, message: "写入权限已撤销", error: new ingestionStore.ResearchIngestionRegistrationError("forbidden", "写入权限已撤销") },
    { name: "publication conflict", status: 409, message: "上传发布冲突", error: new ingestionStore.ResearchIngestionRegistrationError("publication_conflict", "上传发布冲突") }
  ]) {
    await t.test(`${fault.name} leaves permanent inventory unchanged and cleans the request`, async (subtest) => {
      const logs = subtest.mock.method(console, "error", () => undefined);
      const beforeInventory = await permanentInventory(objectRoot);
      const beforeObjects = await db.select().from(schema.researchSourceObjects)
        .where(drizzle.eq(schema.researchSourceObjects.projectId, project.id));
      const beforeJobs = await db.select().from(schema.researchIngestionJobs)
        .where(drizzle.eq(schema.researchIngestionJobs.projectId, project.id));
      const tracked = trackPreparation();
      let registrations = 0;
      let activations = 0;
      const faultApp = makeApp({
        prepareObject: tracked.prepareObject,
        createJob: async (input) => {
          registrations += 1;
          assert.equal(input.deferPublication, true);
          assert.equal(input.stored.created, false);
          throw fault.error;
        },
        activateJob: async () => { activations += 1; throw new Error("must not activate after registration failure"); }
      });
      const bytes = Buffer.from(`# ${fault.name} ${marker}\n\nUnregistered bytes must stay temporary.`);
      const response = await request({
        ...baseHeaders, requestKey: randomUUID(), body: bytes, contentLength: String(bytes.length)
      }, faultApp);
      assert.equal(response.status, fault.status);
      assert.deepEqual(await response.json(), { ok: false, message: fault.message });
      assert.deepEqual(logs.mock.calls.map((call) => call.arguments), fault.status === 500 ? [["research_ingestion_upload_failed"]] : [],
        "上传失败只能记录固定事件，不能传播 Error、SQL、参数、路径或 cause");
      assert.equal(registrations, 1);
      assert.equal(activations, 0);
      assert.equal(tracked.publishCalls, 0);
      assert.deepEqual(await permanentInventory(objectRoot), beforeInventory);
      assert.deepEqual(await db.select().from(schema.researchSourceObjects)
        .where(drizzle.eq(schema.researchSourceObjects.projectId, project.id)), beforeObjects);
      assert.deepEqual(await db.select().from(schema.researchIngestionJobs)
        .where(drizzle.eq(schema.researchIngestionJobs.projectId, project.id)), beforeJobs);
      await tracked.assertClean();
    });
  }

  for (const publishedBeforeFailure of [false, true]) {
    await t.test(`${publishedBeforeFailure ? "post-publish" : "pre-publish"} failure retains a pending placeholder and retries the same job`, async (subtest) => {
      const logs = subtest.mock.method(console, "error", () => undefined);
      const key = randomUUID();
      const bytes = Buffer.from(`# Recover ${publishedBeforeFailure} ${marker}\n\nRetry the durable registration.`);
      const options = { ...baseHeaders, requestKey: key, body: bytes, contentLength: String(bytes.length) };
      const beforeInventory = await permanentInventory(objectRoot);
      let registered: Awaited<ReturnType<ResearchIngestionUploadDependencies["createJob"]>> | undefined;
      const tracked = trackPreparation(async (prepared) => {
        assert.ok(registered, "发布前登记必须已经返回");
        const pending = await ingestionStore.findResearchIngestionJob(registered.job.id);
        assert.ok(pending, "独立连接必须能读取已提交的占位任务");
        assert.equal(ingestionStore.researchIngestionPublicationStatus(pending.checkpoint), "pending");
        if (publishedBeforeFailure) await prepared.publish();
        throw privateUploadFault("synthetic-publication-private-detail");
      });
      const faultApp = makeApp({
        prepareObject: tracked.prepareObject,
        createJob: async (input) => {
          assert.equal(input.deferPublication, true);
          assert.equal(input.stored.created, false);
          registered = await ingestionStore.createOrReuseResearchIngestion(input);
          return registered;
        }
      });
      const failure = await request(options, faultApp);
      assert.equal(failure.status, 500);
      assert.deepEqual(await failure.json(), { ok: false, message: uploadFailureMessage });
      assert.deepEqual(logs.mock.calls.map((call) => call.arguments), [["research_ingestion_upload_failed"]]);
      assert.equal(tracked.publishCalls, 1);
      await tracked.assertClean();
      assert.ok(registered);
      const pending = await ingestionStore.findResearchIngestionJob(registered.job.id);
      assert.ok(pending);
      assert.equal(pending.status, "queued");
      assert.equal(pending.version, registered.job.version);
      assert.equal(pending.attempt, 0);
      assert.equal(ingestionStore.researchIngestionPublicationStatus(pending.checkpoint), "pending");
      assert.equal(await ingestionStore.claimNextResearchIngestionJob("http-pending-must-not-run"), null);
      const afterFailure = await permanentInventory(objectRoot);
      if (publishedBeforeFailure) assert.equal(afterFailure.length, beforeInventory.length + 1);
      else assert.deepEqual(afterFailure, beforeInventory);

      const retryTracked = trackPreparation();
      const retry = await request(options, makeApp({ prepareObject: retryTracked.prepareObject }));
      assert.equal(retry.status, 200);
      const result = await retry.json() as typeof uploaded;
      assert.equal(result.idempotent, true);
      assert.equal(result.job.id, pending.id);
      assert.equal(result.corpusSourceId, registered.corpusSourceId);
      assert.equal(result.job.version, pending.version + 1, "响应必须返回激活后的版本");
      assert.equal(result.job.status, "queued");
      assert.equal(retryTracked.publishCalls, 1);
      await retryTracked.assertClean();
      const ready = await ingestionStore.findResearchIngestionJob(result.job.id);
      assert.ok(ready);
      assert.equal(ingestionStore.researchIngestionPublicationStatus(ready.checkpoint), "ready");
      const sameJobs = await db.select().from(schema.researchIngestionJobs).where(drizzle.and(
        drizzle.eq(schema.researchIngestionJobs.projectId, project.id),
        drizzle.eq(schema.researchIngestionJobs.requestKey, key)
      ));
      assert.equal(sameJobs.length, 1);
      if (publishedBeforeFailure) assert.deepEqual(await permanentInventory(objectRoot), afterFailure);
      else assert.equal((await permanentInventory(objectRoot)).length, beforeInventory.length + 1);
      assert.equal(await worker.runOneResearchIngestionJob({
        owner: "http-publication-retry", objectStore: new objectStore.LocalResearchObjectStore(objectRoot)
      }), "completed");
    });
  }

  await t.test("lost success response replays the ready job without publishing again", async (subtest) => {
    const logs = subtest.mock.method(console, "error", () => undefined);
    const bytes = Buffer.from(`# Lost response ${marker}\n\nAlready activated.`);
    const key = randomUUID();
    const options = { ...baseHeaders, requestKey: key, body: bytes, contentLength: String(bytes.length) };
    let activated: Awaited<ReturnType<ResearchIngestionUploadDependencies["activateJob"]>> | undefined;
    const tracked = trackPreparation();
    const failure = await request(options, makeApp({
      prepareObject: tracked.prepareObject,
      activateJob: async (input) => {
        activated = await ingestionStore.activateResearchIngestionAfterPublication(input);
        throw privateUploadFault("synthetic-response-loss-private-detail");
      }
    }));
    assert.equal(failure.status, 500);
    assert.deepEqual(await failure.json(), { ok: false, message: uploadFailureMessage });
    assert.deepEqual(logs.mock.calls.map((call) => call.arguments), [["research_ingestion_upload_failed"]]);
    assert.ok(activated);
    assert.equal(tracked.publishCalls, 1);
    await tracked.assertClean();
    const beforeReplay = await permanentInventory(objectRoot);
    const replayTracked = trackPreparation(async () => { throw new Error("ready replay must not publish"); });
    const replay = await request(options, makeApp({ prepareObject: replayTracked.prepareObject }));
    assert.equal(replay.status, 200);
    const result = await replay.json() as typeof uploaded;
    assert.equal(result.idempotent, true);
    assert.deepEqual(result.job, activated);
    assert.deepEqual(Object.keys(result.job).sort(), ["id", "publicId", "status", "version"]);
    assert.equal(replayTracked.publishCalls, 0);
    assert.deepEqual(await permanentInventory(objectRoot), beforeReplay);
    await replayTracked.assertClean();
    assert.equal(await worker.runOneResearchIngestionJob({
      owner: "http-response-loss", objectStore: new objectStore.LocalResearchObjectStore(objectRoot)
    }), "completed");
  });

  for (const action of ["cancel", "revoke"] as const) {
    await t.test(`${action} between registration and activation prevents publication`, async () => {
      const beforeInventory = await permanentInventory(objectRoot);
      const bytes = Buffer.from(`# Publication ${action} ${marker}\n\nStop before immutable publication.`);
      const tracked = trackPreparation();
      let registrations = 0;
      const faultApp = makeApp({
        prepareObject: tracked.prepareObject,
        createJob: async (input) => {
          const registered = await ingestionStore.createOrReuseResearchIngestion(input);
          registrations += 1;
          if (action === "cancel") {
            await ownerCaller.researchCorpora.ingestions.cancel({
              projectId: project.id, ingestionId: registered.job.id, expectedVersion: registered.job.version
            });
          } else {
            const [source] = await db.select().from(schema.researchCorpusSources)
              .where(drizzle.eq(schema.researchCorpusSources.id, registered.corpusSourceId));
            assert.ok(source);
            await ownerCaller.researchCorpora.sources.revoke({
              projectId: project.id, corpusSourceId: source.id, expectedVersion: source.version,
              scope: "project_object", reason: "HTTP publication fault test"
            });
          }
          return registered;
        }
      });
      const response = await request({
        ...baseHeaders, requestKey: randomUUID(), body: bytes, contentLength: String(bytes.length)
      }, faultApp);
      assert.equal(response.status, 409);
      assert.match((await response.json() as { message: string }).message, /取消|撤销|撤权/);
      assert.equal(registrations, 1);
      assert.equal(tracked.publishCalls, 0);
      assert.deepEqual(await permanentInventory(objectRoot), beforeInventory);
      await tracked.assertClean();
    });
  }
});
