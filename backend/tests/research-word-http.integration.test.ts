import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function collectKeys(value: unknown, result = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, result);
    return result;
  }
  if (!value || typeof value !== "object") return result;
  for (const [key, item] of Object.entries(value)) {
    result.add(key);
    collectKeys(item, result);
  }
  return result;
}

async function immutableObjectCount(root: string): Promise<number> {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && !entry.parentPath.endsWith("/.tmp")).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

async function responseText(response: Response, sink: string[]): Promise<string> {
  const text = await response.text();
  sink.push(text);
  return text;
}

async function trpcData<T>(response: Response, sink: string[]): Promise<T> {
  const text = await responseText(response, sink);
  const payload: unknown = JSON.parse(text);
  assert.ok(payload && typeof payload === "object" && "result" in payload);
  const result = (payload as { result?: unknown }).result;
  assert.ok(result && typeof result === "object" && "data" in result);
  return (result as { data: T }).data;
}

test("Word 导入、导出 DTO 与下载在真实 Hono+tRPC 传输下保持 ACL、BOLA 与零泄漏", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Word HTTP 集成测试只能运行在隔离库");
  const objectRoot = await mkdtemp(join(tmpdir(), "research-word-http-objects-"));
  const sourceRoot = await mkdtemp(join(tmpdir(), "research-word-http-source-"));
  const previousObjectRoot = process.env.RESEARCH_OBJECT_STORE_DIR;
  process.env.RESEARCH_OBJECT_STORE_DIR = objectRoot;

  const [
    { appRouter }, trpcModule, auth, { db, pool }, schema, drizzle,
    honoAccess, importApi, downloadApi, wordStore, objectStore, wordExport, sectionsLib
  ] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/trpc.ts"),
    import("../src/api/auth.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/hono-access.ts"),
    import("../src/api/research-word-import.ts"),
    import("../src/api/research-word-download.ts"),
    import("../src/lib/research-word-store.ts"),
    import("../src/lib/research-object-store.ts"),
    import("../src/lib/research-word-export.ts"),
    import("../src/lib/manuscript-sections.ts")
  ]);

  const marker = randomUUID();
  const identities = {
    ownerA: { id: 989_301, name: "Word HTTP 甲所有者", role: "user" as const },
    editorA: { id: 989_302, name: "Word HTTP 甲编辑", role: "user" as const },
    viewerA: { id: 989_303, name: "Word HTTP 甲查看者", role: "user" as const },
    outsider: { id: 989_304, name: "Word HTTP 外部用户", role: "user" as const },
    adminOutside: { id: 989_305, name: "Word HTTP 外部管理员", role: "admin" as const },
    ownerB: { id: 989_306, name: "Word HTTP 乙所有者", role: "user" as const }
  };
  const userIds = Object.values(identities).map(({ id }) => id);
  const projectIds: number[] = [];
  const deniedBodies: string[] = [];

  const app = new Hono();
  app.use(honoAccess.HONO_ACCESS_MANIFEST.researchWordImport.path, bodyLimit(importApi.MAX_WORD_IMPORT_BYTES));
  honoAccess.registerHonoRoute(app, "researchWordImport", importApi.uploadResearchWordImport);
  honoAccess.registerHonoRoute(app, "researchWordDownload", downloadApi.downloadResearchWordArtifact);
  app.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc", req: context.req.raw, router: appRouter, createContext: trpcModule.createContext
  }));
  app.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));

  const dbFailureApp = new Hono();
  dbFailureApp.use(honoAccess.HONO_ACCESS_MANIFEST.researchWordImport.path, bodyLimit(importApi.MAX_WORD_IMPORT_BYTES));
  honoAccess.registerHonoRoute(
    dbFailureApp,
    "researchWordImport",
    importApi.createUploadResearchWordImport({
      createJob: async (input) => db.transaction(async (tx) => {
        await tx.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
          .where(drizzle.eq(schema.researchProjects.id, input.projectId)).for("update").limit(1);
        throw new Error("FORCED_WORD_IMPORT_DB_FAILURE");
      })
    })
  );
  dbFailureApp.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));

  const publishFailureStore = new objectStore.LocalResearchObjectStore(objectRoot);
  const publishFailureApp = new Hono();
  publishFailureApp.use(honoAccess.HONO_ACCESS_MANIFEST.researchWordImport.path, bodyLimit(importApi.MAX_WORD_IMPORT_BYTES));
  honoAccess.registerHonoRoute(
    publishFailureApp,
    "researchWordImport",
    importApi.createUploadResearchWordImport({
      prepareObject: async (input) => {
        const prepared = await publishFailureStore.prepareFile(input);
        return { ...prepared, publish: async () => { throw new Error("FORCED_WORD_OBJECT_PUBLICATION_FAILURE"); } };
      }
    })
  );
  publishFailureApp.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));

  let releasePublication!: () => void;
  const publicationBarrier = new Promise<void>((resolve) => { releasePublication = resolve; });
  let observeBoundJob!: (jobId: number) => void;
  const boundJobId = new Promise<number>((resolve) => { observeBoundJob = resolve; });
  const barrierStore = new objectStore.LocalResearchObjectStore(objectRoot);
  const barrierApp = new Hono();
  barrierApp.use(honoAccess.HONO_ACCESS_MANIFEST.researchWordImport.path, bodyLimit(importApi.MAX_WORD_IMPORT_BYTES));
  honoAccess.registerHonoRoute(
    barrierApp,
    "researchWordImport",
    importApi.createUploadResearchWordImport({
      prepareObject: async (input) => {
        const prepared = await barrierStore.prepareFile(input);
        return { ...prepared, publish: async () => {
          await publicationBarrier;
          return prepared.publish();
        } };
      },
      createJob: async (input) => {
        const result = await wordStore.createOrReuseWordImportJob(input);
        observeBoundJob(result.job.id);
        return result;
      }
    })
  );
  barrierApp.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.auditLogs).where(drizzle.and(
          drizzle.like(schema.auditLogs.action, "research_word.%"),
          drizzle.inArray(drizzle.sql<number>`JSON_EXTRACT(${schema.auditLogs.afterValue}, '$.projectId')`, projectIds)
        ));
        const manuscripts = await db.select({ id: schema.researchManuscripts.id })
          .from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        const manuscriptIds = manuscripts.map((row) => row.id);
        if (manuscriptIds.length) {
          await db.delete(schema.researchWordArtifactVersions)
            .where(drizzle.inArray(schema.researchWordArtifactVersions.manuscriptId, manuscriptIds));
          await db.delete(schema.researchWordJobs)
            .where(drizzle.inArray(schema.researchWordJobs.manuscriptId, manuscriptIds));
          await db.delete(schema.researchWordArtifacts)
            .where(drizzle.inArray(schema.researchWordArtifacts.manuscriptId, manuscriptIds));
          await db.delete(schema.manuscriptSections)
            .where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          await db.delete(schema.manuscriptRevisions)
            .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds));
          await db.delete(schema.researchManuscripts)
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
      await removeResearchTestUsers(userIds);
    } finally {
      await pool.end();
      if (previousObjectRoot === undefined) delete process.env.RESEARCH_OBJECT_STORE_DIR;
      else process.env.RESEARCH_OBJECT_STORE_DIR = previousObjectRoot;
      await Promise.all([
        rm(objectRoot, { recursive: true, force: true }),
        rm(sourceRoot, { recursive: true, force: true })
      ]);
    }
  });

  await seedResearchTestUsers(Object.values(identities).map(({ id, name }) => ({ id, name })));
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, identities.adminOutside.id));
  await db.insert(schema.localUsers).values(Object.values(identities).map((identity) => ({
    userId: identity.id,
    username: `word-http-${identity.id}-${marker}`,
    displayName: identity.name,
    email: `word-http-${identity.id}-${marker}@example.invalid`,
    role: identity.role,
    passwordHash: "integration-test-not-a-login-secret",
    status: "active" as const,
    sessionVersion: 1,
    emailVerifiedAt: new Date()
  })));

  async function fixture(ownerId: number, label: string) {
    const [projectInsert] = await db.insert(schema.researchProjects).values({
      ownerId, title: `${label}项目-${marker}`
    });
    const projectId = Number(projectInsert.insertId);
    projectIds.push(projectId);
    await db.insert(schema.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
    const [manuscriptInsert] = await db.insert(schema.researchManuscripts).values({
      projectId, title: `${label}论文`, createdBy: ownerId
    });
    const manuscriptId = Number(manuscriptInsert.insertId);
    const sections = sectionsLib.normalizeManuscriptSections([
      { heading: "引言", level: 1, content: `${label}项目不可跨越的科研正文。` }
    ]);
    const contentHash = sectionsLib.manuscriptContentHash(sections);
    const [revisionInsert] = await db.insert(schema.manuscriptRevisions).values({
      projectId, manuscriptId, revisionNo: 1, contentHash,
      idempotencyKey: randomUUID(), changeSummary: "HTTP fixture", createdBy: ownerId
    });
    const revisionId = Number(revisionInsert.insertId);
    await db.insert(schema.manuscriptSections).values(sections.map((section) => ({
      ...section, projectId, manuscriptId, revisionId
    })));
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId })
      .where(drizzle.eq(schema.researchManuscripts.id, manuscriptId));
    return { projectId, manuscriptId, revisionId, contentHash };
  }

  const a = await fixture(identities.ownerA.id, "甲");
  const b = await fixture(identities.ownerB.id, "乙");
  const exportA = { projectId: a.projectId, manuscriptId: a.manuscriptId, revisionId: a.revisionId };
  await db.insert(schema.projectMembers).values([
    { projectId: a.projectId, userId: identities.editorA.id, role: "editor" },
    { projectId: a.projectId, userId: identities.viewerA.id, role: "viewer" }
  ]);

  const tokens = Object.fromEntries(await Promise.all(Object.entries(identities).map(async ([key, identity]) => [
    key, await auth.signToken(identity.id, identity.role, identity.name, 1)
  ]))) as Record<keyof typeof identities, string>;
  const viewerCookieToken = await auth.signToken(
    identities.viewerA.id, "user", identities.viewerA.name, 1, "oauth"
  );
  const headersFor = (token?: string) => ({
    "content-type": "application/json",
    ...(token ? { "x-local-auth-token": token } : {}),
    "x-request-id": `word-http-${marker}`
  });
  const trpcPost = (procedure: string, input: unknown, token?: string) => app.request(`http://localhost/trpc/${procedure}`, {
    method: "POST", headers: headersFor(token), body: JSON.stringify(input)
  });
  const trpcGet = (procedure: string, input: unknown, headers: Record<string, string>) => app.request(
    `http://localhost/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { method: "GET", headers }
  );

  function docx(label: string) {
    return wordExport.generateResearchWordExport({
      revision: {
        projectPublicId: randomUUID(), manuscriptPublicId: randomUUID(), revisionPublicId: randomUUID(),
        revisionNumber: 1, revisionContentHash: createHash("sha256").update(label).digest("hex"),
        title: `${label}科研论文`,
        sections: [{
          sectionKey: "introduction", heading: "引言", level: 1, sortOrder: 0,
          blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: `${label}安全 DOCX fixture。` }] }]
        }]
      },
      references: [],
      provenance: { pipelineVersion: "word-http-integration-v1", sourceSnapshotHashes: [] }
    });
  }

  const importRequest = (input: {
    token?: string; cookie?: string; projectId?: number; manuscriptId?: number; revisionId?: number;
    bytes?: Buffer; mime?: string; filename?: string; license?: string; requestKey?: string;
    contentLength?: string; transferEncoding?: string;
  }, targetApp = app) => {
    const bytes = input.bytes;
    const headers = new Headers();
    if (input.token) headers.set("x-local-auth-token", input.token);
    if (input.cookie) headers.set("cookie", input.cookie);
    headers.set("x-request-id", `word-http-${marker}`);
    headers.set("content-type", input.mime ?? DOCX_MIME);
    headers.set("x-file-name", encodeURIComponent(input.filename ?? "导入候选.docx"));
    headers.set("x-idempotency-key", input.requestKey ?? randomUUID());
    if (input.license !== undefined) headers.set("x-license-confirmed", input.license);
    if (input.contentLength !== undefined) headers.set("content-length", input.contentLength);
    if (input.transferEncoding !== undefined) headers.set("transfer-encoding", input.transferEncoding);
    return targetApp.request(
      `http://localhost/api/research-word/import?projectId=${input.projectId ?? a.projectId}`
      + `&manuscriptId=${input.manuscriptId ?? a.manuscriptId}&revisionId=${input.revisionId ?? a.revisionId}`,
      { method: "POST", headers, ...(bytes ? { body: new Uint8Array(bytes) } : {}) }
    );
  };

  const deniedFixture = docx(`denied-${marker}`).bytes;
  const deniedCountsBefore = {
    objects: await immutableObjectCount(objectRoot),
    artifacts: (await db.select().from(schema.researchWordArtifacts)).length,
    jobs: (await db.select().from(schema.researchWordJobs)).length,
    versions: (await db.select().from(schema.researchWordArtifactVersions)).length,
    audits: (await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds))).length
  };
  const deniedImports: Response[] = [];
  deniedImports.push(await importRequest({ bytes: deniedFixture, license: "true", contentLength: String(deniedFixture.length) }));
  deniedImports.push(await importRequest({
    token: tokens.viewerA, bytes: deniedFixture, license: "true", contentLength: String(deniedFixture.length)
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerA, bytes: deniedFixture, license: "false", contentLength: String(deniedFixture.length)
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerA, bytes: deniedFixture, mime: "application/octet-stream",
    license: "true", contentLength: String(deniedFixture.length)
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerA, bytes: deniedFixture, license: "true",
    contentLength: String(deniedFixture.length), transferEncoding: "chunked"
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerA, bytes: undefined, license: "true",
    contentLength: String(importApi.MAX_WORD_IMPORT_BYTES + 1)
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerA, bytes: deniedFixture, projectId: a.projectId,
    manuscriptId: b.manuscriptId, revisionId: b.revisionId,
    license: "true", contentLength: String(deniedFixture.length)
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerA, bytes: deniedFixture, projectId: a.projectId,
    manuscriptId: a.manuscriptId, revisionId: b.revisionId,
    license: "true", contentLength: String(deniedFixture.length)
  }));
  deniedImports.push(await importRequest({
    token: tokens.ownerB, bytes: deniedFixture, projectId: b.projectId,
    manuscriptId: a.manuscriptId, revisionId: a.revisionId,
    license: "true", contentLength: String(deniedFixture.length)
  }));
  assert.deepEqual(deniedImports.map((response) => response.status), [401, 403, 400, 400, 411, 413, 404, 404, 404]);
  for (const response of deniedImports) await responseText(response, deniedBodies);

  const deniedExportResponses = [
    await trpcPost("researchWordArtifacts.createExport", {
      ...exportA, requestKey: randomUUID()
    }),
    await trpcPost("researchWordArtifacts.createExport", {
      ...exportA, requestKey: randomUUID()
    }, tokens.viewerA),
    await trpcPost("researchWordArtifacts.createExport", {
      projectId: a.projectId, manuscriptId: b.manuscriptId, revisionId: b.revisionId, requestKey: randomUUID()
    }, tokens.ownerA),
    await trpcPost("researchWordArtifacts.createExport", {
      ...exportA, requestKey: randomUUID(), objectKey: "../../secret", storageProvider: "attacker", createdBy: identities.adminOutside.id
    }, tokens.ownerA)
  ];
  assert.deepEqual(deniedExportResponses.map((response) => response.status), [401, 403, 404, 400]);
  for (const response of deniedExportResponses) await responseText(response, deniedBodies);

  assert.deepEqual({
    objects: await immutableObjectCount(objectRoot),
    artifacts: (await db.select().from(schema.researchWordArtifacts)).length,
    jobs: (await db.select().from(schema.researchWordJobs)).length,
    versions: (await db.select().from(schema.researchWordArtifactVersions)).length,
    audits: (await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds))).length
  }, deniedCountsBefore, "匿名、只读、BOLA、许可/MIME/传输拒绝后对象、作业、版本、审计必须零副作用");

  const forcedFailureFixture = docx(`db-failure-${marker}`).bytes;
  const beforeForcedFailure = {
    objects: await immutableObjectCount(objectRoot),
    jobs: (await db.select().from(schema.researchWordJobs)).length
  };
  const forcedFailure = await importRequest({
    token: tokens.ownerA,
    bytes: forcedFailureFixture,
    license: "true",
    contentLength: String(forcedFailureFixture.length),
    requestKey: `forced-db-failure-${marker}`
  }, dbFailureApp);
  assert.equal(forcedFailure.status, 500);
  await responseText(forcedFailure, deniedBodies);
  assert.deepEqual({
    objects: await immutableObjectCount(objectRoot),
    jobs: (await db.select().from(schema.researchWordJobs)).length
  }, beforeForcedFailure, "真实 MySQL 事务失败不得在对象目录留下 Word 对象");

  const publicationFailureKey = `publication-failure-${marker}`;
  const publicationFailureFixture = docx(`publication-failure-${marker}`).bytes;
  const beforePublicationFailureObjects = await immutableObjectCount(objectRoot);
  const publicationFailure = await importRequest({
    token: tokens.ownerA,
    bytes: publicationFailureFixture,
    license: "true",
    contentLength: String(publicationFailureFixture.length),
    requestKey: publicationFailureKey
  }, publishFailureApp);
  assert.equal(publicationFailure.status, 500);
  await responseText(publicationFailure, deniedBodies);
  assert.equal(await immutableObjectCount(objectRoot), beforePublicationFailureObjects);
  const [publicationFailedJob] = await db.select().from(schema.researchWordJobs)
    .where(drizzle.eq(schema.researchWordJobs.requestKey, publicationFailureKey));
  assert.equal(publicationFailedJob?.status, "packaging");
  assert.equal(await wordStore.claimNextWordImportJob(`publish-failure-probe-${marker}`, 30_000), null,
    "对象发布失败后不可留下 worker 可执行的导入作业");

  const barrierFixture = docx(`publication-barrier-${marker}`).bytes;
  const barrierResponsePromise = importRequest({
    token: tokens.ownerA,
    bytes: barrierFixture,
    license: "true",
    contentLength: String(barrierFixture.length),
    requestKey: `publication-barrier-${marker}`
  }, barrierApp);
  const pendingJobId = await boundJobId;
  const [pendingJob] = await db.select().from(schema.researchWordJobs)
    .where(drizzle.eq(schema.researchWordJobs.id, pendingJobId));
  assert.equal(pendingJob?.status, "packaging");
  assert.equal(pendingJob?.phase, "persist");
  assert.equal(await wordStore.claimNextWordImportJob(`barrier-probe-${marker}`, 30_000), null,
    "数据库已绑定但对象未发布时 worker 不得抢到导入作业");
  releasePublication();
  const barrierResponse = await barrierResponsePromise;
  assert.equal(barrierResponse.status, 202);
  await responseText(barrierResponse, deniedBodies);
  const [activatedJob] = await db.select().from(schema.researchWordJobs)
    .where(drizzle.eq(schema.researchWordJobs.id, pendingJobId));
  assert.equal(activatedJob?.status, "queued");
  assert.equal(activatedJob?.phase, "prepare");

  const importFixture = docx(`accepted-${marker}`).bytes;
  const acceptedRequestKey = `accepted-${marker}`;
  const importedResponse = await importRequest({
    token: tokens.editorA, bytes: importFixture, license: "true", contentLength: String(importFixture.length),
    requestKey: acceptedRequestKey
  });
  assert.equal(importedResponse.status, 202);
  const imported = JSON.parse(await responseText(importedResponse, deniedBodies)) as { item: unknown };
  const importedKeys = collectKeys(imported);
  for (const deniedKey of [
    "inputStorageKey", "inputObjectSha256", "inputHash", "requestKey", "createdBy", "leaseOwner", "errorMessage"
  ]) assert.equal(importedKeys.has(deniedKey), false, `导入 DTO 不得返回 ${deniedKey}`);

  const countAfterAccepted = {
    objects: await immutableObjectCount(objectRoot),
    jobs: (await db.select().from(schema.researchWordJobs)).length
  };
  const conflictingFixture = docx(`conflict-${marker}`).bytes;
  const conflictingImport = await importRequest({
    token: tokens.editorA,
    bytes: conflictingFixture,
    license: "true",
    contentLength: String(conflictingFixture.length),
    requestKey: acceptedRequestKey
  });
  assert.equal(conflictingImport.status, 409);
  await responseText(conflictingImport, deniedBodies);
  assert.deepEqual({
    objects: await immutableObjectCount(objectRoot),
    jobs: (await db.select().from(schema.researchWordJobs)).length
  }, countAfterAccepted, "requestKey 冲突必须在发布前失败且对象目录零新增");

  const concurrentFixture = docx(`concurrent-same-hash-${marker}`).bytes;
  const concurrentBefore = {
    objects: await immutableObjectCount(objectRoot),
    jobs: (await db.select().from(schema.researchWordJobs)).length
  };
  const concurrentImports = await Promise.all([
    importRequest({
      token: tokens.ownerA, bytes: concurrentFixture, license: "true",
      contentLength: String(concurrentFixture.length), requestKey: `concurrent-a-${marker}`
    }),
    importRequest({
      token: tokens.ownerA, bytes: concurrentFixture, license: "true",
      contentLength: String(concurrentFixture.length), requestKey: `concurrent-b-${marker}`
    })
  ]);
  assert.deepEqual(concurrentImports.map((response) => response.status).sort(), [200, 202]);
  for (const response of concurrentImports) await responseText(response, deniedBodies);
  assert.deepEqual({
    objects: await immutableObjectCount(objectRoot),
    jobs: (await db.select().from(schema.researchWordJobs)).length
  }, { objects: concurrentBefore.objects + 1, jobs: concurrentBefore.jobs + 1 },
  "并发同摘要导入只能原子发布一个对象并复用一个作业");

  const exportResponse = await trpcPost("researchWordArtifacts.createExport", {
    ...exportA, requestKey: randomUUID()
  }, tokens.ownerA);
  assert.equal(exportResponse.status, 200);
  const exported = await trpcData<{ item: { publicId: string; version: number } }>(exportResponse, deniedBodies);
  const job = await wordStore.findWordJobByPublicId(a.projectId, exported.item.publicId);
  assert.ok(job);
  await db.update(schema.researchWordJobs).set({
    status: "running", phase: "prepare", leaseOwner: `word-http-worker-${marker}`,
    leaseExpiresAt: new Date(Date.now() + 60_000), startedAt: new Date(), attempt: 1,
    version: drizzle.sql`${schema.researchWordJobs.version} + 1`
  }).where(drizzle.eq(schema.researchWordJobs.id, job!.id));
  const running = await wordStore.findWordJobByPublicId(a.projectId, exported.item.publicId);
  assert.ok(running);
  const downloadable = docx(`download-${marker}`);
  const sourcePath = join(sourceRoot, "download.docx");
  await writeFile(sourcePath, downloadable.bytes, { mode: 0o600 });
  const wordObjectStore = new objectStore.LocalResearchObjectStore(objectRoot);
  const stored = await wordObjectStore.putFile({
    sourcePath, originalFilename: "甲论文-安全下载.docx", declaredMimeType: DOCX_MIME
  });
  const gateHash = (value: string) => createHash("sha256").update(`${marker}:${value}`).digest("hex");
  const version = await wordStore.completeWordExportJob({
    jobId: running!.id, owner: `word-http-worker-${marker}`, expectedVersion: running!.version,
    stored,
    manifest: {
      semanticContentHash: a.contentHash,
      packageSha256: stored.sha256,
      generatorVersion: running!.generatorVersion,
      styleTokenVersion: running!.presetVersion,
      schemaVersion: running!.schemaVersion,
      equationPolicy: running!.equationPolicy
    },
    gates: {
      package: { status: "passed", resultHash: gateHash("package") },
      reopen: { status: "passed", resultHash: gateHash("reopen") },
      render: { status: "passed", resultHash: gateHash("render"), pageCount: 1, warningCount: 0 }
    }
  });

  const versionsResponse = await trpcGet("researchWordArtifacts.listVersions", {
    projectId: a.projectId, manuscriptId: a.manuscriptId
  }, headersFor(tokens.viewerA));
  assert.equal(versionsResponse.status, 200);
  const versions = await trpcData<{ items: Array<Record<string, unknown>> }>(versionsResponse, deniedBodies);
  assert.equal(versions.items.length, 1);
  const versionKeys = collectKeys(versions);
  for (const deniedKey of [
    "storageKey", "storageProvider", "storageBucket", "objectSha256", "etag", "inputHash", "requestKey", "leaseOwner"
  ]) assert.equal(versionKeys.has(deniedKey), false, `版本 DTO 不得返回 ${deniedKey}`);

  const downloadUrl = `http://localhost/api/research-word/versions/${version.publicId}/download?projectId=${a.projectId}`;
  const deniedDownloads = [
    await app.request(downloadUrl),
    await app.request(downloadUrl, { headers: { "x-local-auth-token": tokens.outsider } }),
    await app.request(downloadUrl, { headers: { "x-local-auth-token": tokens.adminOutside } }),
    await app.request(
      `http://localhost/api/research-word/versions/${version.publicId}/download?projectId=${b.projectId}`,
      { headers: { "x-local-auth-token": tokens.ownerB } }
    )
  ];
  assert.deepEqual(deniedDownloads.map((response) => response.status), [401, 404, 404, 404]);
  for (const response of deniedDownloads) await responseText(response, deniedBodies);

  const viewerDownload = await app.request(downloadUrl, {
    headers: { cookie: `subject_agent_oauth_session=${encodeURIComponent(viewerCookieToken)}` }
  });
  assert.equal(viewerDownload.status, 200, "OAuth 会话 Cookie 的 viewer 应可下载项目内 ready 版本");
  assert.equal(viewerDownload.headers.get("content-type"), DOCX_MIME);
  assert.equal(viewerDownload.headers.get("cache-control"), "private, no-store");
  assert.equal(viewerDownload.headers.get("content-length"), String(downloadable.bytes.length));
  const disposition = viewerDownload.headers.get("content-disposition") ?? "";
  assert.match(disposition, /^attachment; filename="research-paper\.docx"; filename\*=UTF-8''/);
  assert.doesNotMatch(disposition, /[\r\n\\/]|sha256|research-word-http/i);
  const downloaded = Buffer.from(await viewerDownload.arrayBuffer());
  assert.deepEqual(downloaded, downloadable.bytes);
  assert.equal(createHash("sha256").update(downloaded).digest("hex"), stored.sha256);
  assert.equal(stored.sha256, version.objectSha256);

  const raceApp = new Hono();
  honoAccess.registerHonoRoute(raceApp, "researchWordDownload", downloadApi.createDownloadResearchWordArtifact({
    objectStore: {
      async read(objectKey: string) {
        const bytes = await wordObjectStore.read(objectKey);
        await db.delete(schema.projectMembers).where(drizzle.and(
          drizzle.eq(schema.projectMembers.projectId, a.projectId),
          drizzle.eq(schema.projectMembers.userId, identities.viewerA.id)
        ));
        return bytes;
      }
    }
  }));
  raceApp.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));
  const revokedDuringRead = await raceApp.request(downloadUrl, {
    headers: { cookie: `subject_agent_oauth_session=${encodeURIComponent(viewerCookieToken)}` }
  });
  assert.equal(revokedDuringRead.status, 404, "对象读取期间撤权必须在发送首字节前再次 fail-closed");
  await db.insert(schema.projectMembers).values({
    projectId: a.projectId, userId: identities.viewerA.id, role: "viewer"
  });

  await db.delete(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, a.projectId),
    drizzle.eq(schema.projectMembers.userId, identities.viewerA.id)
  ));
  const removedDownload = await app.request(downloadUrl, {
    headers: { cookie: `subject_agent_oauth_session=${encodeURIComponent(viewerCookieToken)}` }
  });
  assert.equal(removedDownload.status, 404, "移除成员后旧 Cookie 不得继续下载 Word 正文");
  await responseText(removedDownload, deniedBodies);

  const serialized = deniedBodies.join("\n");
  assert.doesNotMatch(serialized, new RegExp(tokens.ownerA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(serialized, new RegExp(viewerCookieToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(serialized, new RegExp(objectRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(serialized, /inputStorageKey|storageKey|storageBucket|leaseOwner|sha256\/[0-9a-f]{2}\//);
});
