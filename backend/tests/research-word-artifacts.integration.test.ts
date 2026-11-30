import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { RESEARCH_WORD_EXPORT_GENERATOR_VERSION } from "../src/lib/research-word-export.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("Word artifact 导出/导入血缘、ACL、BOLA、幂等与 gate 发布契约", { skip: !enabled }, async (t) => {
  // Direct MySQL procedure evidence (callers below are aliases of this router):
  // researchWordArtifacts.createExport, researchWordArtifacts.byJobId,
  // researchWordArtifacts.listJobs, researchWordArtifacts.listVersions,
  // researchWordArtifacts.cancel, researchWordArtifacts.retry.
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Word artifact 测试只能运行在隔离库");
  const [{ researchWordArtifactsRouter }, { db, pool }, schema, drizzle, store, sectionsLib] = await Promise.all([
    import("../src/api/research-word-artifacts.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-word-store.ts"),
    import("../src/lib/manuscript-sections.ts")
  ]);
  const ids = {
    ownerA: 989_201, editorA: 989_202, reviewerA: 989_203, viewerA: 989_204,
    outsider: 989_205, adminOutside: 989_206, ownerB: 989_207
  };
  const userIds = Object.values(ids);
  const projectIds: number[] = [];
  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: `word-${id}`, role }, authMethod: "local" as const,
    requestId: randomUUID(), clientAddressHash: "word-artifact-test"
  });
  const caller = (id: number, role: "user" | "admin" = "user") => researchWordArtifactsRouter.createCaller(context(id, role));

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.auditLogs).where(drizzle.and(
          drizzle.like(schema.auditLogs.action, "research_word.%"),
          drizzle.inArray(drizzle.sql<number>`JSON_EXTRACT(${schema.auditLogs.afterValue}, '$.projectId')`, projectIds)
        ));
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        const manuscriptIds = manuscripts.map((row) => row.id);
        if (manuscriptIds.length) {
          await db.delete(schema.researchWordArtifactVersions)
            .where(drizzle.inArray(schema.researchWordArtifactVersions.manuscriptId, manuscriptIds));
          await db.delete(schema.researchWordJobs).where(drizzle.inArray(schema.researchWordJobs.manuscriptId, manuscriptIds));
          await db.delete(schema.researchWordArtifacts).where(drizzle.inArray(schema.researchWordArtifacts.manuscriptId, manuscriptIds));
          const proposals = await db.select({ id: schema.manuscriptProposals.id }).from(schema.manuscriptProposals)
            .where(drizzle.inArray(schema.manuscriptProposals.manuscriptId, manuscriptIds));
          if (proposals.length) {
            await db.delete(schema.manuscriptProposalSections)
              .where(drizzle.inArray(schema.manuscriptProposalSections.proposalId, proposals.map((row) => row.id)));
            await db.delete(schema.manuscriptProposals)
              .where(drizzle.inArray(schema.manuscriptProposals.id, proposals.map((row) => row.id)));
          }
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          await db.delete(schema.manuscriptRevisions).where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds));
          await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
    } finally {
      await removeResearchTestUsers(userIds);
      await pool.end();
    }
  });
  await seedResearchTestUsers(userIds.map((id) => ({ id })));

  async function fixture(ownerId: number, label: string) {
    const [projectInsert] = await db.insert(schema.researchProjects).values({ ownerId, title: `${label}-${randomUUID()}` });
    const projectId = Number(projectInsert.insertId);
    projectIds.push(projectId);
    await db.insert(schema.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
    const [manuscriptInsert] = await db.insert(schema.researchManuscripts).values({
      projectId, title: `${label}论文`, createdBy: ownerId
    });
    const manuscriptId = Number(manuscriptInsert.insertId);
    const sections = sectionsLib.normalizeManuscriptSections([
      { heading: "引言", level: 1, content: `${label}项目不可跨越的正文。` }
    ]);
    const contentHash = sectionsLib.manuscriptContentHash(sections);
    const [revisionInsert] = await db.insert(schema.manuscriptRevisions).values({
      projectId, manuscriptId, revisionNo: 1, contentHash,
      idempotencyKey: randomUUID(), changeSummary: "fixture", createdBy: ownerId
    });
    const revisionId = Number(revisionInsert.insertId);
    await db.insert(schema.manuscriptSections).values(sections.map((section) => ({
      ...section, projectId, manuscriptId, revisionId
    })));
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId })
      .where(drizzle.eq(schema.researchManuscripts.id, manuscriptId));
    return { projectId, manuscriptId, revisionId, contentHash, currentRevisionId: revisionId };
  }

  const a = await fixture(ids.ownerA, "甲");
  const b = await fixture(ids.ownerB, "乙");
  await db.insert(schema.projectMembers).values([
    { projectId: a.projectId, userId: ids.editorA, role: "editor" },
    { projectId: a.projectId, userId: ids.reviewerA, role: "reviewer" },
    { projectId: a.projectId, userId: ids.viewerA, role: "viewer" }
  ]);
  const owner = caller(ids.ownerA);
  const editor = caller(ids.editorA);
  const reviewer = caller(ids.reviewerA);
  const viewer = caller(ids.viewerA);
  const outsider = caller(ids.outsider);
  const adminOutside = caller(ids.adminOutside, "admin");
  const ownerB = caller(ids.ownerB);
  const requestKey = randomUUID();
  const exportA = { projectId: a.projectId, manuscriptId: a.manuscriptId, revisionId: a.revisionId };
  const exportB = { projectId: b.projectId, manuscriptId: b.manuscriptId, revisionId: b.revisionId };

  const created = await owner.createExport({ ...exportA, requestKey });
  assert.equal(created.item.status, "queued");
  assert.equal(created.item.direction, "export");
  assert.deepEqual(Object.keys(created.item).sort(), [
    "completedAt", "createdAt", "direction", "failure", "gates", "manuscriptId", "outputProposalId", "phase", "projectId",
    "provenance", "publicId", "revisionId", "startedAt", "status", "updatedAt", "version"
  ]);
  const replay = await owner.createExport({ ...exportA, requestKey });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.item.publicId, created.item.publicId);
  const countBeforeDenied = (await db.select().from(schema.researchWordJobs)).length;
  for (const readOnly of [reviewer, viewer]) {
    await assert.rejects(readOnly.createExport({ ...exportA, requestKey: randomUUID() }), /当前项目角色无权执行此操作/);
  }
  for (const outside of [outsider, adminOutside]) {
    await assert.rejects(outside.createExport({ ...exportA, requestKey: randomUUID() }), /科研项目不存在/);
  }
  await assert.rejects(owner.createExport({
    projectId: a.projectId, manuscriptId: b.manuscriptId, revisionId: b.revisionId, requestKey: randomUUID()
  }), /Word 产物不存在/);
  await assert.rejects(
    (owner.createExport as unknown as (input: unknown) => Promise<unknown>)({
      ...exportA, requestKey: randomUUID(), objectKey: "../../secret", storageProvider: "attacker",
      createdBy: ids.adminOutside, renderGateStatus: "passed"
    }),
    /Unrecognized key/
  );
  assert.equal((await db.select().from(schema.researchWordJobs)).length, countBeforeDenied,
    "BOLA、只读角色和 mass assignment 拒绝必须零副作用");

  const bCreated = await ownerB.createExport({ ...exportB, requestKey: randomUUID() });
  await assert.rejects(viewer.byJobId({ projectId: a.projectId, jobPublicId: bCreated.item.publicId }), /Word 产物不存在/);
  await assert.rejects(owner.cancel({
    projectId: a.projectId, jobPublicId: bCreated.item.publicId, expectedVersion: bCreated.item.version
  }), /Word 产物不存在/);
  await assert.rejects(owner.retry({
    projectId: a.projectId, jobPublicId: bCreated.item.publicId, expectedVersion: bCreated.item.version
  }), /Word 产物不存在/);
  assert.equal((await reviewer.listJobs({ projectId: a.projectId })).items.length, 1);
  assert.equal((await viewer.listJobs({ projectId: a.projectId, manuscriptId: b.manuscriptId })).items.length, 0);

  const claimed = await store.claimNextWordExportJob("word-worker-test", 30_000);
  assert.equal(claimed?.publicId, created.item.publicId);
  assert.ok(claimed);
  const outputSha = hash("valid-docx-package");
  const gates = {
    package: { status: "passed" as const, resultHash: hash("package-gate") },
    reopen: { status: "passed" as const, resultHash: hash("reopen-gate") },
    render: { status: "passed" as const, resultHash: hash("render-gate"), pageCount: 2, warningCount: 0 }
  };
  await assert.rejects(store.completeWordExportJob({
    jobId: claimed!.id, owner: "word-worker-test", expectedVersion: claimed!.version,
    stored: {
      objectKey: `sha256/00/${"0".repeat(64)}`, sha256: outputSha, byteSize: 32,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      detectedFormat: "docx", originalFilename: "论文.docx", created: true
    }, manifest: {
      semanticContentHash: a.contentHash, packageSha256: outputSha,
      generatorVersion: RESEARCH_WORD_EXPORT_GENERATOR_VERSION, styleTokenVersion: "academic-manuscript-v1",
      schemaVersion: "research-word-export-v1", equationPolicy: "escaped-text-placeholder-v1"
    }, gates
  }), /对象/);
  assert.equal((await db.select().from(schema.researchWordArtifactVersions)).length, 0,
    "错误对象 key 不得产生 artifact version");
  const version = await store.completeWordExportJob({
    jobId: claimed!.id, owner: "word-worker-test", expectedVersion: claimed!.version,
    stored: {
      objectKey: `sha256/${outputSha.slice(0, 2)}/${outputSha}`, sha256: outputSha, byteSize: 32,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      detectedFormat: "docx", originalFilename: "甲论文.docx", created: true
    }, manifest: {
      semanticContentHash: a.contentHash, packageSha256: outputSha,
      generatorVersion: RESEARCH_WORD_EXPORT_GENERATOR_VERSION, styleTokenVersion: "academic-manuscript-v1",
      schemaVersion: "research-word-export-v1", equationPolicy: "escaped-text-placeholder-v1"
    }, gates
  });
  assert.equal(version.status, "ready");
  const versionsDto = await viewer.listVersions({ projectId: a.projectId, manuscriptId: a.manuscriptId });
  assert.equal(versionsDto.items.length, 1);
  const serializedVersion = JSON.stringify(versionsDto);
  assert.doesNotMatch(serializedVersion, /storageKey|storageProvider|objectSha256|leaseOwner|inputHash|requestKey/);
  assert.match(versionsDto.items[0]!.downloadUrl, /^\/api\/research-word\/versions\//);
  assert.ok(await store.resolveAuthorizedWordDownload({
    projectId: a.projectId, versionPublicId: version.publicId, userId: ids.viewerA
  }));
  assert.equal(await store.resolveAuthorizedWordDownload({
    projectId: a.projectId, versionPublicId: version.publicId, userId: ids.outsider
  }), null);

  const bJob = await store.findWordJobByPublicId(b.projectId, bCreated.item.publicId);
  assert.ok(bJob);
  await db.update(schema.researchWordJobs).set({
    status: "running", leaseOwner: "word-reservation-worker", attempt: 1,
    leaseExpiresAt: new Date(Date.now() + 30_000),
    version: drizzle.sql`${schema.researchWordJobs.version} + 1`
  }).where(drizzle.eq(schema.researchWordJobs.id, bJob!.id));
  const bRunning = await store.findWordJobByPublicId(b.projectId, bCreated.item.publicId);
  assert.ok(bRunning);
  const bSha = hash("bound-before-publication");
  const bStored = {
    objectKey: `sha256/${bSha.slice(0, 2)}/${bSha}`, sha256: bSha, byteSize: 64,
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const,
    detectedFormat: "docx" as const, originalFilename: "乙论文.docx", created: false
  };
  const reservation = await store.reserveWordExportObject({
    jobId: bRunning!.id, owner: "word-reservation-worker", expectedVersion: bRunning!.version,
    stored: bStored,
    manifest: {
      semanticContentHash: b.contentHash, packageSha256: bSha,
      generatorVersion: bRunning!.generatorVersion, styleTokenVersion: bRunning!.presetVersion,
      schemaVersion: bRunning!.schemaVersion, equationPolicy: bRunning!.equationPolicy
    }, gates
  });
  assert.equal(reservation.status, "invalidated", "发布预留不能在对象落盘前对用户可见");
  assert.equal((await ownerB.listVersions({ projectId: b.projectId, manuscriptId: b.manuscriptId })).items.length, 0);
  assert.equal(await store.resolveAuthorizedWordDownload({
    projectId: b.projectId, versionPublicId: reservation.publicId, userId: ids.ownerB
  }), null, "发布预留不得形成可下载的悬空版本");
  const replayedReservation = await store.reserveWordExportObject({
    jobId: bRunning!.id, owner: "word-reservation-worker", expectedVersion: bRunning!.version,
    stored: bStored,
    manifest: {
      semanticContentHash: b.contentHash, packageSha256: bSha,
      generatorVersion: bRunning!.generatorVersion, styleTokenVersion: bRunning!.presetVersion,
      schemaVersion: bRunning!.schemaVersion, equationPolicy: bRunning!.equationPolicy
    }, gates
  });
  assert.equal(replayedReservation.id, reservation.id, "重启恢复必须复用同一发布预留");
  const bVersion = await store.finalizeReservedWordExport({
    jobId: bRunning!.id, owner: "word-reservation-worker",
    expectedVersion: bRunning!.version, versionId: reservation.id
  });
  assert.equal(bVersion.status, "ready");
  assert.equal((await ownerB.listVersions({ projectId: b.projectId, manuscriptId: b.manuscriptId })).items.length, 1);

  const importSha = hash("server-validated-import-docx");
  const importCreated = await store.createOrReuseWordImportJob({
    ...a, requestKey: randomUUID(), createdBy: ids.editorA,
    stored: {
      objectKey: `sha256/${importSha.slice(0, 2)}/${importSha}`, sha256: importSha, byteSize: 128,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      detectedFormat: "docx", originalFilename: "外部修订.docx", created: true
    }
  });
  assert.equal(importCreated.job.direction, "import");
  await db.update(schema.researchWordJobs).set({
    status: "running", leaseOwner: "crashed-import-worker",
    leaseExpiresAt: new Date(Date.now() - 60_000), attempt: 1
  }).where(drizzle.eq(schema.researchWordJobs.id, importCreated.job.id));
  const importClaimed = await store.claimNextWordImportJob("word-import-test", 30_000);
  assert.equal(importClaimed?.id, importCreated.job.id);
  const importVersionBeforeHeartbeat = importClaimed!.version;
  assert.equal(await store.renewWordJobLease(importClaimed!.id, "word-import-test", 30_000), true);
  assert.equal((await db.select().from(schema.researchWordJobs)
    .where(drizzle.eq(schema.researchWordJobs.id, importClaimed!.id)))[0]?.version, importVersionBeforeHeartbeat,
  "心跳续租不得令 worker 的完成 CAS version 自我失效");
  await db.update(schema.projectMembers).set({ role: "viewer" }).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, a.projectId),
    drizzle.eq(schema.projectMembers.userId, ids.editorA)
  ));
  await assert.rejects(store.loadWordImportPayload(importClaimed!.id, "word-import-test"), /租约或对象已经失效/,
    "创建人撤去写权限后 worker load 必须 fail-closed");
  await db.update(schema.projectMembers).set({ role: "editor" }).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, a.projectId),
    drizzle.eq(schema.projectMembers.userId, ids.editorA)
  ));
  const importPayload = await store.loadWordImportPayload(importClaimed!.id, "word-import-test");
  assert.equal(importPayload.object.objectKey, `sha256/${importSha.slice(0, 2)}/${importSha}`);
  const importedSections = sectionsLib.normalizeManuscriptSections([
    { heading: "引言", level: 1, content: "导入内容只能进入待审 proposal。" }
  ]);
  const importResult = await store.completeWordImportJob({
    jobId: importClaimed!.id, owner: "word-import-test", expectedVersion: importClaimed!.version,
    proposal: {
      title: "Word 导入候选", sections: importedSections,
      contentHash: sectionsLib.manuscriptContentHash(importedSections)
    }, gates
  });
  const [proposal] = await db.select().from(schema.manuscriptProposals)
    .where(drizzle.eq(schema.manuscriptProposals.id, importResult.proposalId));
  assert.equal(proposal?.status, "pending");
  assert.equal(proposal?.proposalKind, "word_import");
  assert.equal((await db.select().from(schema.researchManuscripts)
    .where(drizzle.eq(schema.researchManuscripts.id, a.manuscriptId)))[0]?.currentRevisionId, a.currentRevisionId,
  "DOCX 导入完成不得静默覆盖当前 revision");
});
