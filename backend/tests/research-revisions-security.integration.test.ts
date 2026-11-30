import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { TRPCError } from "@trpc/server";
import {
  cleanupResearchRevisionFixtures,
  createResearchRevisionFixture
} from "./fixtures/research-revision-test-fixture.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function collectKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => {
    output.add(key);
    collectKeys(item, output);
  });
  return output;
}

test("P1-04 研究修订在真实 MySQL 中保持 BOLA、逐次确认、CAS、撤权脱敏与 proposal-only", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "研究修订安全测试只能运行在隔离库");
  const [{ appRouter }, store, contract, revisionModel, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/research-revision-store.ts"),
    import("../src/lib/research-revision-contract.ts"), import("../src/lib/research-revision-model.ts"), import("../src/db/client.ts"),
    import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const ids = { owner: 988_701, editor: 988_702, reviewer: 988_703, viewer: 988_704,
    outsider: 988_705, admin: 988_706, ownerB: 988_707 } as const;
  const userIds = Object.values(ids);
  const projectIds: number[] = [];
  const oldDeepSeekKey = process.env.DEEPSEEK_API_KEY;
  const oldSiliconflowKey = process.env.SILICONFLOW_API_KEY;
  const oldGenerator = process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID;
  const oldReviewer = process.env.RESEARCH_REVISION_REVIEWER_MODEL_ID;
  // Provider availability is a fixture; this test persists proposals without model calls.
  process.env.DEEPSEEK_API_KEY = "test-only-revision-placeholder-not-a-provider-key";
  process.env.SILICONFLOW_API_KEY = "test-only-revision-placeholder-not-a-provider-key";
  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: `修订安全 ${id}`, role }, authMethod: "local" as const,
    requestId: `revision-security-${marker}-${id}`, clientAddressHash: "revision-security"
  });
  const caller = (id: number, role: "user" | "admin" = "user") => appRouter.createCaller(context(id, role));
  const owner = caller(ids.owner);
  const editor = caller(ids.editor);
  const reviewer = caller(ids.reviewer);
  const viewer = caller(ids.viewer);
  const outsider = caller(ids.outsider);
  const adminOutside = caller(ids.admin, "admin");
  const ownerB = caller(ids.ownerB);
  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });

  t.after(async () => {
    try {
      await cleanupResearchRevisionFixtures({ appRouter, db, schema, drizzle, projectIds, userIds });
    } finally {
      if (oldGenerator === undefined) delete process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID;
      else process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID = oldGenerator;
      if (oldReviewer === undefined) delete process.env.RESEARCH_REVISION_REVIEWER_MODEL_ID;
      else process.env.RESEARCH_REVISION_REVIEWER_MODEL_ID = oldReviewer;
      if (oldDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = oldDeepSeekKey;
      if (oldSiliconflowKey === undefined) delete process.env.SILICONFLOW_API_KEY;
      else process.env.SILICONFLOW_API_KEY = oldSiliconflowKey;
      // cleanup helper removes users; tolerate a partial fixture failure before it ran.
      await removeResearchTestUsers(userIds).catch(() => undefined);
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, ids.admin));
  const a = await createResearchRevisionFixture({ appRouter, db, schema, drizzle, ownerId: ids.owner, label: "甲", marker });
  const b = await createResearchRevisionFixture({ appRouter, db, schema, drizzle, ownerId: ids.ownerB, label: "乙", marker });
  projectIds.push(a.project.id, b.project.id);
  await db.insert(schema.projectMembers).values([
    { projectId: a.project.id, userId: ids.editor, role: "editor" },
    { projectId: a.project.id, userId: ids.reviewer, role: "reviewer" },
    { projectId: a.project.id, userId: ids.viewer, role: "viewer" }
  ]);
  const processing = await owner.researchRevisions.processing({ projectId: a.project.id });
  assert.equal(processing.enabled, true);
  assert.ok(processing.generatorModelAlias && processing.reviewerModelAlias);
  const createInput = (requestKey: string, overrides: Record<string, unknown> = {}) => ({
    projectId: a.project.id, manuscriptId: a.manuscriptId, baseRevisionId: a.revisionId,
    targetSectionId: a.sectionId, evidenceIds: [a.evidenceId], objective: "依据冻结全文修正样本数",
    requestKey, confirmExternalProcessing: true as const,
    confirmedGeneratorModelAlias: processing.generatorModelAlias!,
    confirmedReviewerModelAlias: processing.reviewerModelAlias!, ...overrides
  });

  const beforeUnavailable = {
    jobs: Number((await db.select({ count: drizzle.count() }).from(schema.researchRevisionJobs))[0]!.count),
    audits: Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs))[0]!.count)
  };
  process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID = "not-registered-revision-model";
  assert.equal((await owner.researchRevisions.processing({ projectId: a.project.id })).enabled, false,
    "任一生成/评审 alias 未注册、未 allowlist 或缺 key 时 processing 必须 fail closed");
  await assert.rejects(owner.researchRevisions.create(createInput(`no-model-${marker}`)));
  assert.deepEqual({
    jobs: Number((await db.select({ count: drizzle.count() }).from(schema.researchRevisionJobs))[0]!.count),
    audits: Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs))[0]!.count)
  }, beforeUnavailable, "模型不可用时 create 不得产生 job 或 disclosure audit");
  if (oldGenerator === undefined) delete process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID;
  else process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID = oldGenerator;

  const primaryKey = `primary-${marker}`;
  const primary = await owner.researchRevisions.create(createInput(primaryKey));
  assert.equal(primary.idempotent, false);
  const primaryReplay = await owner.researchRevisions.create(createInput(primaryKey));
  assert.equal(primaryReplay.idempotent, true);
  await expectCode(owner.researchRevisions.create(createInput(primaryKey, { objective: "同 key 的另一目标" })), "CONFLICT");

  async function materializeWaiting(expectedPublicId: string, markerText: string) {
    const queued = await store.findResearchRevisionJob(a.project.id, expectedPublicId);
    assert.ok(queued);
    await store.loadResearchRevisionJobInput(queued);
    const workerOwner = `revision-worker-${markerText}`;
    await db.update(schema.researchRevisionJobs).set({
      status: "running", phase: "generate", attempt: 1, leaseOwner: workerOwner,
      leaseExpiresAt: new Date(Date.now() + 60_000), heartbeatAt: new Date(), startedAt: new Date(),
      nextAttemptAt: null, version: queued.version + 1
    })
      .where(drizzle.eq(schema.researchRevisionJobs.id, queued.id));
    const claimed = await store.findResearchRevisionJob(a.project.id, expectedPublicId);
    assert.ok(claimed && claimed.publicId === expectedPublicId);
    const loaded = await store.loadResearchRevisionJobInput(claimed);
    const start = loaded.baseSection.content.indexOf("十个");
    assert.ok(start >= 0);
    const patchSet = contract.materializeResearchRevisionPatchSet({
      baseSection: loaded.baseSection, allowedEvidenceKeys: loaded.evidence.map((item) => item.evidenceKey),
      output: { summary: `GENERATOR_SUMMARY_${markerText}`, patches: [{
        sectionKey: loaded.baseSection.sectionKey, start, end: start + 2, before: "十个", replacement: "十二个",
        intent: "factual", rationale: `PATCH_RATIONALE_${markerText}`, evidenceKeys: [loaded.evidence[0]!.evidenceKey]
      }] }
    });
    const review = contract.materializeResearchRevisionReview({
      patchSet, allowedEvidenceKeys: loaded.evidence.map((item) => item.evidenceKey),
      output: { overall: "approve", summary: `REVIEW_SUMMARY_${markerText}`,
        findings: [{ patchKey: patchSet.patches[0]!.patchKey, severity: "info", category: "evidence",
          message: `FINDING_SECRET_${markerText}`, evidenceKeys: [loaded.evidence[0]!.evidenceKey] }],
        patchReviews: [{ patchKey: patchSet.patches[0]!.patchKey, recommendation: "accept",
          reason: `REVIEW_REASON_${markerText}`, evidenceKeys: [loaded.evidence[0]!.evidenceKey] }] }
    });
    assert.equal(await store.beginResearchRevisionReview({ jobId: claimed.id, owner: workerOwner }), true);
    assert.equal(await store.completeResearchRevisionReview({
      jobId: claimed.id, owner: workerOwner, patchSet, review,
      generatorUsage: { inputTokens: 20, outputTokens: 10, costMicros: 30 },
      reviewerUsage: { inputTokens: 30, outputTokens: 10, costMicros: 40 }
    }), true);
    return owner.researchRevisions.byId({ projectId: a.project.id, jobId: expectedPublicId });
  }

  const primaryWaiting = await materializeWaiting(primary.job.id, "PRIMARY");
  assert.equal(primaryWaiting.job.status, "waiting_for_decision");
  assert.ok(primaryWaiting.patchSet && primaryWaiting.patchSet.items.length === 1);
  const primaryItem = primaryWaiting.patchSet.items[0]!;
  assert.equal(primaryItem.before, "十个");
  assert.equal(primaryItem.replacement, "十二个");
  assert.equal((await reviewer.researchRevisions.byId({ projectId: a.project.id, jobId: primary.job.id })).patchSet?.items.length, 1);
  assert.equal((await viewer.researchRevisions.byId({ projectId: a.project.id, jobId: primary.job.id })).patchSet?.items.length, 1);
  await expectCode(outsider.researchRevisions.byId({ projectId: a.project.id, jobId: primary.job.id }), "NOT_FOUND");
  await expectCode(adminOutside.researchRevisions.byId({ projectId: a.project.id, jobId: primary.job.id }), "NOT_FOUND");
  await expectCode(ownerB.researchRevisions.byId({ projectId: b.project.id, jobId: primary.job.id }), "NOT_FOUND");
  await expectCode(reviewer.researchRevisions.decidePatch({
    projectId: a.project.id, jobId: primary.job.id, patchItemId: primaryItem.id,
    expectedJobVersion: primaryWaiting.job.version, expectedPatchSetVersion: primaryWaiting.patchSet.version,
    expectedPatchItemVersion: primaryItem.version, decision: "accept", requestKey: `reviewer-${marker}`
  }), "FORBIDDEN");

  const decideInput = {
    projectId: a.project.id, jobId: primary.job.id, patchItemId: primaryItem.id,
    expectedJobVersion: primaryWaiting.job.version, expectedPatchSetVersion: primaryWaiting.patchSet.version,
    expectedPatchItemVersion: primaryItem.version, decision: "accept" as const, requestKey: `accept-${marker}`
  };
  const decisions = await Promise.all(Array.from({ length: 20 }, () =>
    editor.researchRevisions.decidePatch(decideInput)));
  assert.equal(decisions.filter((result) => !result.idempotent).length, 1, "20 路同 key 决策只能一次 CAS 落库");
  const decided = await owner.researchRevisions.byId({ projectId: a.project.id, jobId: primary.job.id });
  assert.ok(decided.patchSet);
  await expectCode(editor.researchRevisions.decidePatch({ ...decideInput, decision: "reject", reason: "异 payload" }), "CONFLICT");
  const beforeFinalize = await db.select().from(schema.researchManuscripts)
    .where(drizzle.eq(schema.researchManuscripts.id, a.manuscriptId)).then((rows) => rows[0]);
  assert.ok(beforeFinalize);
  const proposalKey = `proposal-${marker}`;
  const finalizeInput = { projectId: a.project.id, jobId: primary.job.id,
    expectedJobVersion: decided.job.version, expectedPatchSetVersion: decided.patchSet.version,
    requestKey: proposalKey, title: "样本数修订建议" };
  const finalized = await Promise.all(Array.from({ length: 20 }, () =>
    owner.researchRevisions.finalize(finalizeInput)));
  assert.equal(finalized.filter((result) => !result.idempotent).length, 1, "20 路 finalize 只能创建一个 proposal");
  assert.equal(new Set(finalized.map((result) => result.outputProposalId)).size, 1);
  const exactReplay = await owner.researchRevisions.finalize(finalizeInput);
  assert.equal(exactReplay.idempotent, true);
  await expectCode(owner.researchRevisions.finalize({ ...finalizeInput, title: "不同标题" }), "CONFLICT");
  await expectCode(owner.researchRevisions.finalize({ ...finalizeInput, requestKey: `other-${marker}` }), "CONFLICT");
  const afterFinalize = await db.select().from(schema.researchManuscripts)
    .where(drizzle.eq(schema.researchManuscripts.id, a.manuscriptId)).then((rows) => rows[0]);
  assert.equal(afterFinalize?.currentRevisionId, beforeFinalize.currentRevisionId, "finalize 只能创建 proposal，不能移动 currentRevision");
  assert.equal((await db.select({ count: drizzle.count() }).from(schema.manuscriptRevisions)
    .where(drizzle.eq(schema.manuscriptRevisions.manuscriptId, a.manuscriptId)))[0]?.count, 2);

  const revokeCreated = await owner.researchRevisions.create(createInput(`revoke-${marker}`));
  const revokeWaiting = await materializeWaiting(revokeCreated.job.id, "REVOKE");
  assert.ok(revokeWaiting.patchSet && JSON.stringify(revokeWaiting.patchSet).includes("FINDING_SECRET_REVOKE"));
  const revokeItem = revokeWaiting.patchSet.items[0]!;
  const proposalCountBeforeRevoke = Number((await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
    .where(drizzle.eq(schema.manuscriptProposals.projectId, a.project.id)))[0]!.count);
  await owner.researchCorpora.sources.revoke({
    projectId: a.project.id, corpusSourceId: a.corpusSourceId, expectedVersion: 1,
    scope: "corpus", reason: "研究修订撤权安全测试"
  });
  const afterRevoke = await viewer.researchRevisions.byId({ projectId: a.project.id, jobId: revokeCreated.job.id });
  assert.equal(afterRevoke.job.status, "stale");
  assert.equal(afterRevoke.patchSet, null, "撤权后 before/replacement/rationale/finding 必须 fail-closed");
  assert.equal(JSON.stringify(afterRevoke).includes("FINDING_SECRET_REVOKE"), false);
  await expectCode(editor.researchRevisions.decidePatch({
    projectId: a.project.id, jobId: revokeCreated.job.id, patchItemId: revokeItem.id,
    expectedJobVersion: revokeWaiting.job.version, expectedPatchSetVersion: revokeWaiting.patchSet.version,
    expectedPatchItemVersion: revokeItem.version, decision: "accept", requestKey: `rvd-${marker}`
  }), "CONFLICT");
  await expectCode(editor.researchRevisions.finalize({
    projectId: a.project.id, jobId: revokeCreated.job.id, expectedJobVersion: revokeWaiting.job.version,
    expectedPatchSetVersion: revokeWaiting.patchSet.version, requestKey: `rvf-${marker}`, title: "不可创建"
  }), "CONFLICT");
  assert.equal(Number((await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
    .where(drizzle.eq(schema.manuscriptProposals.projectId, a.project.id)))[0]!.count), proposalCountBeforeRevoke);
  assert.equal((await db.select().from(schema.researchRevisionPatchSets)
    .where(drizzle.eq(schema.researchRevisionPatchSets.jobId,
      (await db.select({ id: schema.researchRevisionJobs.id }).from(schema.researchRevisionJobs)
        .where(drizzle.eq(schema.researchRevisionJobs.publicId, revokeCreated.job.id)))[0]!.id)))[0]?.status, "invalidated");

  // Role and child-ID substitution attempts are intentionally after the derived tree checks.
  await expectCode(reviewer.researchRevisions.create(createInput(`role-r-${marker}`)), "FORBIDDEN");
  await expectCode(viewer.researchRevisions.create(createInput(`role-v-${marker}`)), "FORBIDDEN");
  await expectCode(outsider.researchRevisions.create(createInput(`role-o-${marker}`)), "NOT_FOUND");
  await expectCode(adminOutside.researchRevisions.create(createInput(`role-a-${marker}`)), "NOT_FOUND");
  await expectCode(owner.researchRevisions.create(createInput(`idor-m-${marker}`, { manuscriptId: b.manuscriptId })), "NOT_FOUND");
  await expectCode(owner.researchRevisions.create(createInput(`idor-r-${marker}`, { baseRevisionId: b.revisionId })), "CONFLICT");
  await expectCode(owner.researchRevisions.create(createInput(`idor-s-${marker}`, { targetSectionId: b.sectionId })), "NOT_FOUND");
  await expectCode(owner.researchRevisions.create(createInput(`idor-e-${marker}`, { evidenceIds: [b.evidenceId] })), "CONFLICT");

  const retryCreated = await ownerB.researchRevisions.create({
    projectId: b.project.id, manuscriptId: b.manuscriptId, baseRevisionId: b.revisionId, targetSectionId: b.sectionId,
    evidenceIds: [b.evidenceId], objective: "验证重试逐次确认", requestKey: `retryc-${marker}`,
    confirmExternalProcessing: true, confirmedGeneratorModelAlias: processing.generatorModelAlias!,
    confirmedReviewerModelAlias: processing.reviewerModelAlias!
  });
  await ownerB.researchRevisions.cancel({ projectId: b.project.id, jobId: retryCreated.job.id, expectedVersion: retryCreated.job.version });
  const cancelled = await ownerB.researchRevisions.byId({ projectId: b.project.id, jobId: retryCreated.job.id });
  await assert.rejects(ownerB.researchRevisions.retry({ ...{
    projectId: b.project.id, jobId: retryCreated.job.id, expectedVersion: cancelled.job.version,
    requestKey: `retry-${marker}`, confirmExternalProcessing: false,
    confirmedGeneratorModelAlias: processing.generatorModelAlias!, confirmedReviewerModelAlias: processing.reviewerModelAlias!
  } as never }), (error: unknown) => error instanceof TRPCError && error.code === "BAD_REQUEST");
  const retryStateBeforeUnavailable = await store.findResearchRevisionJob(b.project.id, retryCreated.job.id);
  const retryAuditBeforeUnavailable = Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs))[0]!.count);
  process.env.RESEARCH_REVISION_REVIEWER_MODEL_ID = "not-registered-reviewer-model";
  await assert.rejects(ownerB.researchRevisions.retry({
    projectId: b.project.id, jobId: retryCreated.job.id, expectedVersion: cancelled.job.version,
    requestKey: `retryx-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias!, confirmedReviewerModelAlias: processing.reviewerModelAlias!
  }));
  assert.deepEqual(await store.findResearchRevisionJob(b.project.id, retryCreated.job.id), retryStateBeforeUnavailable,
    "reviewer unavailable must not mutate retry job");
  assert.equal(Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs))[0]!.count), retryAuditBeforeUnavailable,
    "reviewer unavailable must not create disclosure audit");
  if (oldReviewer === undefined) delete process.env.RESEARCH_REVISION_REVIEWER_MODEL_ID;
  else process.env.RESEARCH_REVISION_REVIEWER_MODEL_ID = oldReviewer;
  await db.update(schema.researchRevisionJobs).set({ generatorPromptVersion: "research-revision-generator-json-v1" })
    .where(drizzle.eq(schema.researchRevisionJobs.publicId, retryCreated.job.id));
  const legacyState = await store.findResearchRevisionJob(b.project.id, retryCreated.job.id);
  const legacyAuditCount = Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs))[0]!.count);
  await assert.rejects(ownerB.researchRevisions.retry({
    projectId: b.project.id, jobId: retryCreated.job.id, expectedVersion: cancelled.job.version,
    requestKey: `retrylegacy-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias!, confirmedReviewerModelAlias: processing.reviewerModelAlias!
  }), (error: unknown) => error instanceof TRPCError && error.code === "BAD_REQUEST");
  assert.deepEqual(await store.findResearchRevisionJob(b.project.id, retryCreated.job.id), legacyState,
    "旧 prompt 作业不得在原 job 上静默升级 provenance");
  assert.equal(Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs))[0]!.count), legacyAuditCount,
    "旧 prompt retry 在外发前失败且不新增 disclosure audit");
  await db.update(schema.researchRevisionJobs).set({ generatorPromptVersion: revisionModel.RESEARCH_REVISION_GENERATOR_PROMPT_VERSION })
    .where(drizzle.eq(schema.researchRevisionJobs.publicId, retryCreated.job.id));
  const retried = await ownerB.researchRevisions.retry({
    projectId: b.project.id, jobId: retryCreated.job.id, expectedVersion: cancelled.job.version,
    requestKey: `retry-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias!, confirmedReviewerModelAlias: processing.reviewerModelAlias!
  });
  const retryReplay = await ownerB.researchRevisions.retry({
    projectId: b.project.id, jobId: retryCreated.job.id, expectedVersion: cancelled.job.version,
    requestKey: `retry-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias!, confirmedReviewerModelAlias: processing.reviewerModelAlias!
  });
  assert.equal(retried.job.status, "queued");
  assert.equal(retryReplay.job.id, retried.job.id);

  process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID = "qwen3-8b";
  await assert.rejects(store.loadResearchRevisionJobInput(
    (await store.findResearchRevisionJob(b.project.id, retryCreated.job.id))!
  ), /模型配置已变化/);
  if (oldGenerator === undefined) delete process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID;
  else process.env.RESEARCH_REVISION_GENERATOR_MODEL_ID = oldGenerator;

  const safeDtoKeys = collectKeys({ primaryWaiting, afterRevoke, finalized: exactReplay, retried });
  for (const forbidden of ["leaseOwner", "leaseExpiresAt", "checkpoint", "requestKey", "requestHash", "confirmedBy",
    "createdBy", "errorCategory", "apiKey", "baseUrl", "rawResponse", "providerResponse"]) {
    assert.equal(safeDtoKeys.has(forbidden), false, `DTO 不得暴露 ${forbidden}`);
  }
  const auditRows = await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
  const auditJson = JSON.stringify(auditRows);
  assert.equal(auditJson.includes(a.sourceContent), false);
  assert.equal(auditJson.includes("FINDING_SECRET"), false);
  assert.equal(auditJson.includes("PATCH_RATIONALE"), false);
  const createDisclosure = auditRows.filter((row: { action: string; targetId: unknown }) =>
    row.action === "research_revision.disclose_create" && String(row.targetId) === primary.job.id);
  assert.equal(createDisclosure.length, 1, "create 同 key replay 的披露审计必须同事务且只写一次");
  const retryDisclosure = auditRows.filter((row: { action: string; targetId: unknown }) =>
    row.action === "research_revision.disclose_retry" && String(row.targetId) === retryCreated.job.id);
  assert.equal(retryDisclosure.length, 1, "retry 同 key replay 的披露审计必须只写一次");
});
