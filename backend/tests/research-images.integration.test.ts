import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";
import { syntheticPng } from "./fixtures/research-image-security-fixtures.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

async function files(root: string): Promise<number> {
  try {
    return (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length;
  } catch {
    return 0;
  }
}

function keys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => keys(item, out));
  else if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => {
    out.add(key); keys(item, out);
  });
  return out;
}

test("图片上传与观察 API 在真实 Hono+tRPC 下隔离项目、角色、ID 与敏感 DTO", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "图片集成测试只能运行在隔离库");
  const objectRoot = await mkdtemp(join(tmpdir(), "research-image-http-objects-"));
  const sanitizerRoot = await mkdtemp(join(tmpdir(), "research-image-http-sanitizer-"));
  const previousModel = process.env.RESEARCH_IMAGE_MODEL_ID;
  process.env.RESEARCH_IMAGE_MODEL_ID = "paddleocr-vl-1.5";

  const [
    { appRouter }, trpcModule, auth, { db, pool }, schema, drizzle, honoAccess,
    uploadApi, contentApi, sanitizerLib, imageStore, imageContract
  ] = await Promise.all([
    import("../src/api/root.ts"), import("../src/trpc.ts"), import("../src/api/auth.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/hono-access.ts"), import("../src/api/research-image-upload.ts"),
    import("../src/api/research-image-content.ts"), import("../src/lib/research-image-sanitizer.ts"),
    import("../src/lib/research-image-store.ts"), import("../src/lib/research-image-contract.ts")
  ]);
  const cleanPng = syntheticPng();
  const sanitizer = sanitizerLib.createResearchImageSanitizer({
    temporaryRoot: sanitizerRoot,
    decoder: {
      async sanitize(request) {
        await writeFile(join(request.workingDirectory, "sanitized.png"), cleanPng, { flag: "wx", mode: 0o600 });
        return { decoderVersion: "fixture-decoder-v1" };
      }
    }
  });
  const upload = uploadApi.createUploadResearchImage({
    sanitizer, objectStore: new imageStore.LocalResearchImageObjectStore(objectRoot)
  });
  const mainErrors: string[] = [];
  function uploadOnlyApp(handler: ReturnType<typeof uploadApi.createUploadResearchImage>) {
    const candidate = new Hono();
    candidate.use(honoAccess.HONO_ACCESS_MANIFEST.researchImageUpload.path, bodyLimit(uploadApi.MAX_RESEARCH_IMAGE_UPLOAD_BYTES));
    honoAccess.registerHonoRoute(candidate, "researchImageUpload", handler);
    candidate.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));
    return candidate;
  }
  const app = new Hono();
  app.use(honoAccess.HONO_ACCESS_MANIFEST.researchImageUpload.path, bodyLimit(uploadApi.MAX_RESEARCH_IMAGE_UPLOAD_BYTES));
  honoAccess.registerHonoRoute(app, "researchImageUpload", upload);
  honoAccess.registerHonoRoute(app, "researchImageContent", contentApi.createDownloadResearchImagePage({
    objectStore: new imageStore.LocalResearchImageObjectStore(objectRoot)
  }));
  app.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc", req: context.req.raw, router: appRouter, createContext: trpcModule.createContext
  }));
  app.onError((error, context) => {
    const cause = (error as { cause?: { code?: unknown; errno?: unknown } }).cause;
    mainErrors.push(`${error.name}:${String(cause?.code ?? "unknown")}:${String(cause?.errno ?? "unknown")}`);
    return context.json({ ok: false, message: "服务器处理请求失败" }, 500);
  });

  const identities = {
    ownerA: { id: 989_601, name: "图片甲所有者", role: "user" as const },
    editorA: { id: 989_602, name: "图片甲编辑", role: "user" as const },
    reviewerA: { id: 989_603, name: "图片甲审阅", role: "user" as const },
    viewerA: { id: 989_604, name: "图片甲查看", role: "user" as const },
    outsider: { id: 989_605, name: "图片外部用户", role: "user" as const },
    adminOutside: { id: 989_606, name: "图片外部管理员", role: "admin" as const },
    ownerB: { id: 989_607, name: "图片乙所有者", role: "user" as const }
  };
  const userIds = Object.values(identities).map((item) => item.id);
  const projectIds: number[] = [];
  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.observations).where(drizzle.inArray(schema.observations.projectId, projectIds));
        await db.delete(schema.observationRuns).where(drizzle.inArray(schema.observationRuns.projectId, projectIds));
        await db.delete(schema.attachmentPages).where(drizzle.inArray(schema.attachmentPages.projectId, projectIds));
        await db.delete(schema.projectAttachments).where(drizzle.inArray(schema.projectAttachments.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
      await removeResearchTestUsers(userIds);
    } finally {
      await pool.end();
      if (previousModel === undefined) delete process.env.RESEARCH_IMAGE_MODEL_ID;
      else process.env.RESEARCH_IMAGE_MODEL_ID = previousModel;
      await Promise.all([rm(objectRoot, { recursive: true, force: true }), rm(sanitizerRoot, { recursive: true, force: true })]);
    }
  });

  await seedResearchTestUsers(Object.values(identities));
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, identities.adminOutside.id));
  await db.insert(schema.localUsers).values(Object.values(identities).map((identity) => ({
    userId: identity.id, username: `image-http-${identity.id}-${randomUUID()}`,
    displayName: identity.name, email: `image-http-${identity.id}@example.invalid`, role: identity.role,
    passwordHash: "integration-test-not-a-login-secret", status: "active" as const,
    sessionVersion: 1, emailVerifiedAt: new Date()
  })));
  async function project(ownerId: number, label: string) {
    const [inserted] = await db.insert(schema.researchProjects).values({ ownerId, title: `${label}图片项目` });
    const id = Number(inserted.insertId); projectIds.push(id);
    await db.insert(schema.projectMembers).values({ projectId: id, userId: ownerId, role: "owner" });
    return id;
  }
  const projectA = await project(identities.ownerA.id, "甲");
  const projectB = await project(identities.ownerB.id, "乙");
  await db.insert(schema.projectMembers).values([
    { projectId: projectA, userId: identities.editorA.id, role: "editor" },
    { projectId: projectA, userId: identities.reviewerA.id, role: "reviewer" },
    { projectId: projectA, userId: identities.viewerA.id, role: "viewer" }
  ]);
  const tokens = Object.fromEntries(await Promise.all(Object.entries(identities).map(async ([name, identity]) => [
    name, await auth.signToken(identity.id, identity.role, identity.name, 1)
  ]))) as Record<keyof typeof identities, string>;
  const authHeader = (token?: string) => token ? { "x-local-auth-token": token } : {};
  const sourcePng = syntheticPng({ textMetadata: "private fixture metadata" });
  async function uploadImage(
    projectId: number,
    token: string,
    requestKey: string,
    extras = "",
    body = sourcePng,
    target: Hono = app
  ) {
    return target.request(`http://localhost/api/research-images/upload?projectId=${projectId}${extras}`, {
      method: "POST",
      headers: {
        ...authHeader(token), "content-type": "image/png", "content-length": String(body.length),
        "x-file-name": encodeURIComponent("科研图.png"), "x-idempotency-key": requestKey,
        "x-license-confirmed": "true"
      },
      body
    });
  }
  async function post(path: string, input: unknown, token?: string) {
    return app.request(`http://localhost/trpc/${path}`, {
      method: "POST", headers: { ...authHeader(token), "content-type": "application/json" }, body: JSON.stringify(input)
    });
  }
  async function get(path: string, input: unknown, token?: string) {
    return app.request(`http://localhost/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`, {
      headers: authHeader(token)
    });
  }

  const initial = {
    attachments: (await db.select({ value: drizzle.count() }).from(schema.projectAttachments))[0]!.value,
    pages: (await db.select({ value: drizzle.count() }).from(schema.attachmentPages))[0]!.value,
    objects: await files(objectRoot)
  };
  assert.equal((await uploadImage(projectA, tokens.viewerA, `viewer.${randomUUID()}`)).status, 403);
  assert.equal((await uploadImage(projectA, tokens.outsider, `outside.${randomUUID()}`)).status, 404);
  assert.equal((await uploadImage(projectA, tokens.adminOutside, `admin.${randomUUID()}`)).status, 404);
  assert.equal((await uploadImage(projectA, tokens.ownerA, `extra.${randomUUID()}`, "&objectKey=forged")).status, 400);
  const afterDenied = {
    attachments: (await db.select({ value: drizzle.count() }).from(schema.projectAttachments))[0]!.value,
    pages: (await db.select({ value: drizzle.count() }).from(schema.attachmentPages))[0]!.value,
    objects: await files(objectRoot)
  };
  assert.deepEqual(afterDenied, initial, "拒绝请求不得写数据库或对象存储");

  const concurrentKeyA = `upload.${randomUUID()}`;
  const [responseA, responseB] = await Promise.all([
    uploadImage(projectA, tokens.ownerA, concurrentKeyA),
    uploadImage(projectB, tokens.ownerB, `upload.${randomUUID()}`)
  ]);
  assert.equal(responseA.status, 201);
  assert.equal(responseB.status, 201, mainErrors.join(" | "));
  const uploadedA = await responseA.json() as { item: { publicId: string; version: number }; page: { publicId: string } };
  const uploadedB = await responseB.json() as { item: { publicId: string }; page: { publicId: string } };
  assert.equal(await files(objectRoot), 1, "同 hash 并发跨项目上传只能发布一个内容寻址对象");

  const distinctSource = syntheticPng({ width: 2, height: 1, textMetadata: "distinct source" });
  const distinctSanitized = syntheticPng({ width: 2, height: 1 });
  const distinctSanitizer = {
    async sanitize(input: {
      bytes: Buffer; originalFilename: string; declaredMimeType: string; attachmentRef: string; pageIndex: number;
    }) {
      const source = imageContract.preflightResearchImageUpload(input);
      const receipt = imageContract.verifyResearchImageSanitizedOutput({
        source,
        sanitizedBytes: distinctSanitized,
        attachmentRef: input.attachmentRef,
        pageIndex: input.pageIndex,
        sanitizerVersion: "fixture-sanitizer-v1",
        decoderVersion: "fixture-decoder-v1"
      });
      return { receipt, sanitizedBytes: distinctSanitized };
    }
  };
  const zeroEffectBefore = {
    attachments: (await db.select({ value: drizzle.count() }).from(schema.projectAttachments))[0]!.value,
    pages: (await db.select({ value: drizzle.count() }).from(schema.attachmentPages))[0]!.value,
    objects: await files(objectRoot)
  };
  const conflictApp = uploadOnlyApp(uploadApi.createUploadResearchImage({
    sanitizer: distinctSanitizer,
    objectStore: new imageStore.LocalResearchImageObjectStore(objectRoot)
  }));
  assert.equal((await uploadImage(
    projectB, tokens.ownerA, concurrentKeyA, "", distinctSource, conflictApp
  )).status, 404, "跨项目访问必须先于幂等冲突隐藏");
  const projectASecond = await project(identities.ownerA.id, "甲冲突");
  assert.equal((await uploadImage(
    projectASecond, tokens.ownerA, concurrentKeyA, "", distinctSource, conflictApp
  )).status, 409);

  const dbFailureApp = uploadOnlyApp(uploadApi.createUploadResearchImage({
    sanitizer: distinctSanitizer,
    objectStore: new imageStore.LocalResearchImageObjectStore(objectRoot),
    registerAttachment: async () => db.transaction(async (tx) => {
      await tx.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
        .where(drizzle.eq(schema.researchProjects.id, projectA)).for("update").limit(1);
      throw new Error("FIXTURE_DATABASE_FAILURE");
    })
  }));
  assert.equal((await uploadImage(
    projectA, tokens.ownerA, `db-failure.${randomUUID()}`, "", distinctSource, dbFailureApp
  )).status, 500);

  const revokeRaceApp = uploadOnlyApp(uploadApi.createUploadResearchImage({
    sanitizer: distinctSanitizer,
    objectStore: new imageStore.LocalResearchImageObjectStore(objectRoot),
    registerAttachment: async (input) => {
      await db.delete(schema.projectMembers).where(drizzle.and(
        drizzle.eq(schema.projectMembers.projectId, projectA),
        drizzle.eq(schema.projectMembers.userId, identities.editorA.id)
      ));
      return imageStore.createOrReuseResearchImageAttachment(input);
    }
  }));
  assert.equal((await uploadImage(
    projectA, tokens.editorA, `revoked-race.${randomUUID()}`, "", distinctSource, revokeRaceApp
  )).status, 404, "ACL 预检后撤权必须由绑定事务再次拒绝");
  await db.insert(schema.projectMembers).values({ projectId: projectA, userId: identities.editorA.id, role: "editor" });
  assert.deepEqual({
    attachments: (await db.select({ value: drizzle.count() }).from(schema.projectAttachments))[0]!.value,
    pages: (await db.select({ value: drizzle.count() }).from(schema.attachmentPages))[0]!.value,
    objects: await files(objectRoot)
  }, zeroEffectBefore, "conflict、真实 DB 回滚与撤权竞态都必须在磁盘发布前结束且数据库零副作用");

  for (const token of [tokens.reviewerA, tokens.viewerA]) {
    assert.equal((await get("researchImages.list", { projectId: projectA }, token)).status, 200);
    const detail = await get("researchImages.byId", { projectId: projectA, attachmentId: uploadedA.item.publicId }, token);
    assert.equal(detail.status, 200);
    const body = await detail.json();
    const exposed = keys(body);
    for (const forbidden of ["storageKey", "storageBucket", "sourceSha256", "attachmentSha256", "requestKey", "inputHash", "confirmedBy", "leaseOwner", "errorCategory"]) {
      assert.equal(exposed.has(forbidden), false, `DTO 不得返回 ${forbidden}`);
    }
  }
  assert.notEqual((await get("researchImages.byId", { projectId: projectA, attachmentId: uploadedA.item.publicId }, tokens.outsider)).status, 200);
  assert.notEqual((await get("researchImages.byId", { projectId: projectA, attachmentId: uploadedA.item.publicId }, tokens.adminOutside)).status, 200);

  const contentUrl = (projectId: number, pageId: string) =>
    `http://localhost/api/research-images/pages/${pageId}/content?projectId=${projectId}`;
  assert.equal((await app.request(contentUrl(projectA, uploadedA.page.publicId))).status, 401);
  assert.equal((await app.request(contentUrl(projectA, uploadedA.page.publicId), { headers: authHeader(tokens.outsider) })).status, 404);
  assert.equal((await app.request(contentUrl(projectA, uploadedA.page.publicId), { headers: authHeader(tokens.adminOutside) })).status, 404);
  assert.equal((await app.request(contentUrl(projectA, uploadedB.page.publicId), { headers: authHeader(tokens.viewerA) })).status, 404);
  const content = await app.request(contentUrl(projectA, uploadedA.page.publicId), { headers: authHeader(tokens.viewerA) });
  assert.equal(content.status, 200);
  assert.equal(content.headers.get("content-type"), "image/png");
  assert.equal(content.headers.get("cache-control"), "private, no-store, max-age=0");
  assert.match(content.headers.get("content-disposition") ?? "", /^inline; filename="research-image-[0-9a-f-]{36}\.png"$/);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), cleanPng);

  const runCount = async () => Number((await db.select({ value: drizzle.count() }).from(schema.observationRuns))[0]!.value);
  const beforeRunDenials = await runCount();
  const start = {
    projectId: projectA, attachmentId: uploadedA.item.publicId, pageId: uploadedA.page.publicId,
    capability: "ocr", requestKey: `observe.${randomUUID()}`, confirmExternalProcessing: true
  };
  assert.notEqual((await post("researchImages.startObservation", start, tokens.viewerA)).status, 200);
  assert.notEqual((await post("researchImages.startObservation", { ...start, requestKey: `cross.${randomUUID()}`, pageId: uploadedB.page.publicId }, tokens.ownerA)).status, 200);
  assert.notEqual((await post("researchImages.startObservation", { ...start, requestKey: `mass.${randomUUID()}`, modelAlias: "forged" }, tokens.ownerA)).status, 200);
  assert.equal(await runCount(), beforeRunDenials, "写权限、BOLA、mass assignment 拒绝必须零副作用");

  const started = await post("researchImages.startObservation", start, tokens.ownerA);
  assert.equal(started.status, 200);
  const startedBody = await started.json() as { result: { data: { item: { publicId: string; version: number } } } };
  const run = startedBody.result.data.item;
  const [internalRun] = await db.select().from(schema.observationRuns).where(drizzle.eq(schema.observationRuns.publicId, run.publicId));
  assert.ok(internalRun);
  assert.equal((await post("researchImages.cancel", { projectId: projectA, runId: run.publicId, expectedVersion: run.version }, tokens.editorA)).status, 200);

  await db.update(schema.observationRuns).set({ status: "failed", completedAt: new Date(), errorCategory: "fixture", version: 3 })
    .where(drizzle.eq(schema.observationRuns.id, internalRun.id));
  assert.notEqual((await post("researchImages.retry", {
    projectId: projectA, runId: run.publicId, expectedVersion: 3, confirmExternalProcessing: false
  }, tokens.ownerA)).status, 200);
  assert.equal((await post("researchImages.retry", {
    projectId: projectA, runId: run.publicId, expectedVersion: 3, confirmExternalProcessing: true
  }, tokens.ownerA)).status, 200);

  const [retried] = await db.select().from(schema.observationRuns).where(drizzle.eq(schema.observationRuns.id, internalRun.id));
  assert.ok(retried);
  const workerOwner = `image-http-worker.${randomUUID()}`;
  // MySQL DATETIME 与 JS 毫秒精度不同；推进一秒模拟下一次 worker poll。
  const claimed = await imageStore.claimNextResearchImageObservationRun(workerOwner, 60_000, new Date(Date.now() + 1_000));
  if (!claimed) {
    const [live] = await db.select().from(schema.observationRuns).where(drizzle.eq(schema.observationRuns.id, retried.id));
    assert.fail(`真实 worker claim 失败：${JSON.stringify({
      status: live?.status, errorCategory: live?.errorCategory,
      attempt: live?.attempt, maxAttempts: live?.maxAttempts, nextAttemptAt: live?.nextAttemptAt,
      modelAlias: live?.modelAlias, modelVersion: live?.modelVersion,
      config: imageStore.loadResearchImageObservationConfig()
    })}`);
  }
  assert.equal(claimed.id, retried.id);
  const payload = await imageStore.loadResearchImageObservationPayload(
    retried.id, workerOwner, new imageStore.LocalResearchImageObjectStore(objectRoot)
  );
  assert.equal(payload.page.attachmentRef, uploadedA.item.publicId);
  assert.deepEqual(payload.sanitizedBytes, cleanPng);
  assert.equal(await imageStore.renewResearchImageObservationLease(retried.id, workerOwner, 60_000), true);
  const contentHash = createHash("sha256").update("撤权后必须遮蔽的观察正文").digest("hex");
  await db.insert(schema.observations).values({
    publicId: randomUUID(), projectId: projectA, attachmentId: retried.attachmentId,
    pageId: retried.pageId, runId: retried.id, ordinal: 0, kind: "ocr_text",
    content: "撤权后必须遮蔽的观察正文", contentHash, confidencePpm: 800_000,
    bboxX: 0, bboxY: 0, bboxWidth: 1, bboxHeight: 1, pageWidth: 1, pageHeight: 1,
    regionHash: createHash("sha256").update("region").digest("hex"),
    observationHash: createHash("sha256").update("observation").digest("hex"),
    reviewRequired: false, reviewState: "not_required"
  });
  assert.notEqual((await post("researchImages.revoke", {
    projectId: projectA, attachmentId: uploadedA.item.publicId,
    expectedVersion: uploadedA.item.version, forgedStorageKey: "forged"
  }, tokens.ownerA)).status, 200);
  assert.notEqual((await post("researchImages.revoke", {
    projectId: projectA, attachmentId: uploadedA.item.publicId,
    expectedVersion: uploadedA.item.version
  }, tokens.viewerA)).status, 200);
  assert.equal((await post("researchImages.revoke", {
    projectId: projectA, attachmentId: uploadedA.item.publicId,
    expectedVersion: uploadedA.item.version
  }, tokens.editorA)).status, 200);
  const [[revokedRun], [revokedObservation]] = await Promise.all([
    db.select().from(schema.observationRuns).where(drizzle.eq(schema.observationRuns.id, retried.id)),
    db.select().from(schema.observations).where(drizzle.eq(schema.observations.runId, retried.id))
  ]);
  assert.equal(revokedRun?.status, "cancelled");
  assert.equal(revokedObservation?.status, "invalidated");
  assert.equal(revokedObservation?.content, null);
  assert.equal((await app.request(contentUrl(projectA, uploadedA.page.publicId), { headers: authHeader(tokens.ownerA) })).status, 404);
  assert.notEqual((await get("researchImages.byId", { projectId: projectA, attachmentId: uploadedA.item.publicId }, tokens.ownerA)).status, 200);

  const quotaBytes = uploadApi.MAX_RESEARCH_IMAGE_UPLOAD_BYTES;
  await db.update(schema.attachmentPages).set({ byteSize: quotaBytes - distinctSanitized.length })
    .where(drizzle.eq(schema.attachmentPages.publicId, uploadedA.page.publicId));
  const quotaProjectA = await project(identities.ownerA.id, "甲配额并发一");
  const quotaProjectB = await project(identities.ownerA.id, "甲配额并发二");
  const quotaApp = uploadOnlyApp(uploadApi.createUploadResearchImage({
    sanitizer: distinctSanitizer,
    objectStore: new imageStore.LocalResearchImageObjectStore(objectRoot),
    quota: { projectBytes: quotaBytes, userBytes: quotaBytes }
  }));
  const objectsBeforeQuotaRace = await files(objectRoot);
  const quotaResponses = await Promise.all([
    uploadImage(quotaProjectA, tokens.ownerA, `quota-a.${randomUUID()}`, "", distinctSource, quotaApp),
    uploadImage(quotaProjectB, tokens.ownerA, `quota-b.${randomUUID()}`, "", distinctSource, quotaApp)
  ]);
  assert.deepEqual(quotaResponses.map((response) => response.status).sort(), [201, 413],
    "跨项目并发必须由用户行锁串行计费，只允许一个请求消耗剩余额度");
  assert.equal(await files(objectRoot), objectsBeforeQuotaRace + 1,
    "额度拒绝不能增加第二个对象；成功请求只发布一个已绑定的新 hash");

  await db.delete(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, projectA), drizzle.eq(schema.projectMembers.userId, identities.viewerA.id)
  ));
  assert.notEqual((await get("researchImages.byId", { projectId: projectA, attachmentId: uploadedA.item.publicId }, tokens.viewerA)).status, 200);
  await mkdir(join(objectRoot, ".assert-clean"), { recursive: true });
  assert.deepEqual(await readdir(sanitizerRoot), [], "成功与失败后都不得遗留原图临时工作区");
});
