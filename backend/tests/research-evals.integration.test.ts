import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function allKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => allKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value as Record<string, unknown>).forEach(([key, item]) => {
    output.add(key);
    allKeys(item, output);
  });
  return output;
}

test("P0-00C 正式 canary Runner 在真实 MySQL 中闭合 ACL、幂等、租约、报告与撤权", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "科研评测 Runner 只能运行在隔离 MySQL");
  const [{ appRouter }, worker, evalStore, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/lib/research-eval-worker.ts"),
    import("../src/lib/research-eval-store.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const ids = { owner: 989_501, editor: 989_502, reviewer: 989_503, outsider: 989_504 } as const;
  const userIds = Object.values(ids);
  const projectIds: number[] = [];
  const previous = {
    sourceCommit: process.env.RESEARCH_EVAL_SOURCE_COMMIT,
    migrationHead: process.env.RESEARCH_EVAL_MIGRATION_HEAD,
    runtimeDigest: process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
  };
  process.env.RESEARCH_EVAL_SOURCE_COMMIT = "a".repeat(40);
  process.env.RESEARCH_EVAL_MIGRATION_HEAD = "0030_tricky_wild_child";
  process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = `sha256:${"b".repeat(64)}`;
  const caller = (id: number) => appRouter.createCaller({
    user: { id, name: `评测用户-${id}`, role: "user" },
    authMethod: "local",
    requestId: `eval-${marker}-${id}`,
    clientAddressHash: "eval-integration"
  });
  const owner = caller(ids.owner);
  const editor = caller(ids.editor);
  const reviewer = caller(ids.reviewer);
  const outsider = caller(ids.outsider);
  const admin = appRouter.createCaller({
    user: { id: ids.owner, name: `评测管理员-${ids.owner}`, role: "admin" },
    authMethod: "local",
    requestId: `eval-admin-${marker}`,
    clientAddressHash: "eval-admin-integration"
  });
  const runNext = async (ownerName: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await worker.runOneResearchEval({ owner: ownerName });
      if (result !== "idle") return result;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return "idle" as const;
  };

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.researchEvalBudgetReservations).where(drizzle.inArray(schema.researchEvalBudgetReservations.projectId, projectIds));
        await db.delete(schema.researchEvalCaseTraces).where(drizzle.inArray(schema.researchEvalCaseTraces.projectId, projectIds));
        await db.delete(schema.researchEvalJudgePairs).where(drizzle.inArray(schema.researchEvalJudgePairs.projectId, projectIds));
        await db.delete(schema.researchEvalMetrics).where(drizzle.inArray(schema.researchEvalMetrics.projectId, projectIds));
        await db.delete(schema.researchEvalModelCalls).where(drizzle.inArray(schema.researchEvalModelCalls.projectId, projectIds));
        await db.delete(schema.researchEvalRunCases).where(drizzle.inArray(schema.researchEvalRunCases.projectId, projectIds));
        // Retry lineage is immutable. Once dependent ledgers are gone, remove
        // test-only runs from descendants to ancestors instead of weakening
        // the production FK/trigger invariant for cleanup.
        const cleanupRuns = await db.select({ id: schema.researchEvalRuns.id })
          .from(schema.researchEvalRuns)
          .where(drizzle.inArray(schema.researchEvalRuns.projectId, projectIds))
          .orderBy(drizzle.desc(schema.researchEvalRuns.id));
        for (const run of cleanupRuns) {
          await db.delete(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, run.id));
        }
        await db.delete(schema.researchEvalCases).where(drizzle.inArray(schema.researchEvalCases.projectId, projectIds));
        await db.delete(schema.researchEvalDatasets).where(drizzle.inArray(schema.researchEvalDatasets.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await removeResearchTestUsers(userIds);
    } finally {
      if (previous.sourceCommit === undefined) delete process.env.RESEARCH_EVAL_SOURCE_COMMIT;
      else process.env.RESEARCH_EVAL_SOURCE_COMMIT = previous.sourceCommit;
      if (previous.migrationHead === undefined) delete process.env.RESEARCH_EVAL_MIGRATION_HEAD;
      else process.env.RESEARCH_EVAL_MIGRATION_HEAD = previous.migrationHead;
      if (previous.runtimeDigest === undefined) delete process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST;
      else process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = previous.runtimeDigest;
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  const project = await owner.researchProjects.create({ title: `正式 Runner ${marker}`, description: "deterministic no-egress canary" });
  projectIds.push(project.id);
  await db.insert(schema.projectMembers).values([
    { projectId: project.id, userId: ids.editor, role: "editor" },
    { projectId: project.id, userId: ids.reviewer, role: "reviewer" }
  ]);

  const processing = await owner.researchEvals.processing({ projectId: project.id });
  assert.equal(processing.enabled, true);
  assert.equal(processing.externalProcessing, false);
  assert.equal(processing.caseCount, 4);
  assert.match(processing.disclaimer, /不评价模型或科研答案质量/);
  await assert.rejects(outsider.researchEvals.processing({ projectId: project.id }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "NOT_FOUND");
    return true;
  });
  await assert.rejects(reviewer.researchEvals.create({ projectId: project.id, requestKey: `reviewer-${marker}` }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "FORBIDDEN");
    return true;
  });
  await assert.rejects(owner.researchEvals.create({
    projectId: project.id,
    requestKey: `mass-${marker}`,
    modelAlias: "caller-controlled"
  } as never), /Unrecognized key/);

  const requestKey = `primary-${marker}`;
  const concurrent = await Promise.all(Array.from({ length: 20 }, () => editor.researchEvals.create({ projectId: project.id, requestKey })));
  assert.equal(new Set(concurrent.map((item) => item.run.publicId)).size, 1);
  assert.equal(concurrent.filter((item) => !item.replayed).length, 1);
  const created = concurrent[0]!.run;
  const runResult = await runNext(`eval-worker-${marker}`);
  assert.equal(runResult, "completed");
  const report = await reviewer.researchEvals.report({ projectId: project.id, runPublicId: created.publicId });
  assert.equal(report.run.status, "completed");
  assert.equal(report.run.usedCandidateCalls, 0);
  assert.equal(report.run.usedJudgeCalls, 0);
  assert.equal(report.cases.length, 4);
  assert.ok(report.cases.every((item) => item.status === "passed"
    && item.metric?.passed === true && item.metrics.length === 1 && item.metrics[0]?.passed === true));
  assert.match(report.reportHash, /^[0-9a-f]{64}$/);
  const deniedKeys = ["requestKey", "requestHash", "leaseOwner", "leaseExpiresAt", "manifestDocument", "definitionDocument", "prompt", "answer", "rawResponse", "endpoint", "apiKey"];
  const keys = allKeys(report);
  deniedKeys.forEach((key) => assert.equal(keys.has(key), false, `评测 DTO 不得暴露 ${key}`));
  await assert.rejects(owner.analytics.llmOps(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "FORBIDDEN");
    return true;
  }, "普通项目成员不能读取跨项目评测管理聚合");
  const management = (await admin.analytics.llmOps()).researchEvals;
  assert.equal(management.windowDays, 30);
  assert.ok(management.runs.total >= 1 && management.runs.completed >= 1);
  assert.ok(management.cases.total >= 4 && management.cases.passed >= 4);
  assert.ok(management.cases.traceCoverageRate > 0);
  assert.ok(management.cases.latencySampleSize >= 4);
  assert.ok(management.datasets.some((item) => item.datasetVersion === processing.datasetVersion
    && item.maturity === "canary" && item.completed >= 1));
  assert.ok(management.metrics.length >= 4 && management.metrics.every((item) => item.total >= item.passed));
  assert.equal(management.usage.candidateCalls, 0);
  assert.equal(management.usage.judgeCalls, 0);
  assert.match(management.disclaimer, /不代表专家金标、真实外部 Judge 或模型质量/);
  const managementKeys = allKeys(management);
  ["projectId", "runPublicId", "publicId", "createdBy", "confirmedBy", "prompt", "answer", "receiptHash", "internalId"]
    .forEach((key) => assert.equal(managementKeys.has(key), false, `管理聚合不得暴露 ${key}`));
  assert.equal((await owner.researchEvals.byId({ projectId: project.id, runPublicId: created.publicId })).run.status, "completed");
  assert.ok((await owner.researchEvals.list({ projectId: project.id, limit: 20 })).items.some((item) => item.publicId === created.publicId));

  const cancellable = await owner.researchEvals.create({ projectId: project.id, requestKey: `cancel-${marker}` });
  const cancelled = await owner.researchEvals.cancel({
    projectId: project.id,
    runPublicId: cancellable.run.publicId,
    expectedVersion: cancellable.run.version
  });
  assert.equal(cancelled.run.status, "cancelled");
  const retried = await owner.researchEvals.retry({
    projectId: project.id,
    runPublicId: cancelled.run.publicId,
    expectedVersion: cancelled.run.version,
    requestKey: `retry-${marker}`
  });
  assert.notEqual(retried.run.publicId, cancelled.run.publicId, "重试必须创建新的不可变运行");
  assert.equal(await runNext(`eval-worker-retry-${marker}`), "completed");

  const revoke = await editor.researchEvals.create({ projectId: project.id, requestKey: `revoke-${marker}` });
  await db.delete(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, project.id),
    drizzle.eq(schema.projectMembers.userId, ids.editor)
  ));
  let stale = await owner.researchEvals.byId({ projectId: project.id, runPublicId: revoke.run.publicId });
  for (let attempt = 0; attempt < 200 && stale.run.status === "queued"; attempt += 1) {
    await worker.runOneResearchEval({ owner: `eval-worker-revoke-${marker}` });
    stale = await owner.researchEvals.byId({ projectId: project.id, runPublicId: revoke.run.publicId });
    if (stale.run.status === "queued") await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(stale.run.status, "stale");
  const staleCases = await db.select({ status: schema.researchEvalRunCases.status, failureCode: schema.researchEvalRunCases.failureCode })
    .from(schema.researchEvalRunCases)
    .innerJoin(schema.researchEvalRuns, drizzle.eq(schema.researchEvalRuns.id, schema.researchEvalRunCases.evalRunId))
    .where(drizzle.eq(schema.researchEvalRuns.publicId, revoke.run.publicId));
  assert.equal(staleCases.length, 4);
  assert.ok(staleCases.every((item) => item.status === "stale"
    && item.failureCode === "authorization_or_project_stale"),
  "撤权导致 run 终态时，全部 pending case 必须在同一事务进入 stale 终态");
  const staleMetrics = await db.select().from(schema.researchEvalMetrics)
    .innerJoin(schema.researchEvalRuns, drizzle.eq(schema.researchEvalRuns.id, schema.researchEvalMetrics.evalRunId))
    .where(drizzle.eq(schema.researchEvalRuns.publicId, revoke.run.publicId));
  assert.equal(staleMetrics.length, 0, "撤权后旧 worker 不得落指标或正文");

  await db.insert(schema.projectMembers).values({ projectId: project.id, userId: ids.editor, role: "editor" });
  const runningRevoke = await editor.researchEvals.create({ projectId: project.id, requestKey: `running-revoke-${marker}` });
  const runningOwner = `eval-worker-running-revoke-${marker}`;
  let claimed = await evalStore.claimResearchEvalRun(runningOwner, 30_000);
  for (let attempt = 0; claimed && claimed.publicId !== runningRevoke.run.publicId && attempt < 200; attempt += 1) {
    await evalStore.completeResearchEvalRun({ runId: claimed.id, owner: runningOwner });
    claimed = await evalStore.claimResearchEvalRun(runningOwner, 30_000);
  }
  assert.equal(claimed?.publicId, runningRevoke.run.publicId);
  await db.delete(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, project.id),
    drizzle.eq(schema.projectMembers.userId, ids.editor)
  ));
  assert.equal(await evalStore.completeResearchEvalRun({ runId: claimed!.id, owner: runningOwner }), "stale");
  const runningStale = await owner.researchEvals.byId({ projectId: project.id, runPublicId: runningRevoke.run.publicId });
  assert.equal(runningStale.run.status, "stale", "运行中撤权必须在本次提交边界立即终止，不能等待租约过期");
  const runningStaleMetrics = await db.select().from(schema.researchEvalMetrics)
    .where(drizzle.eq(schema.researchEvalMetrics.evalRunId, claimed!.id));
  assert.equal(runningStaleMetrics.length, 0, "运行中撤权后旧 worker 不得落任何指标");

  await db.insert(schema.projectMembers).values({ projectId: project.id, userId: ids.editor, role: "editor" });
  const datasetStale = await editor.researchEvals.create({ projectId: project.id, requestKey: `dataset-stale-${marker}` });
  const [datasetStaleRun] = await db.select({ id: schema.researchEvalRuns.id, datasetId: schema.researchEvalRuns.datasetId })
    .from(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.publicId, datasetStale.run.publicId)).limit(1);
  assert.ok(datasetStaleRun);
  await db.update(schema.researchEvalDatasets).set({ status: "retired", retiredAt: new Date() })
    .where(drizzle.eq(schema.researchEvalDatasets.id, datasetStaleRun.datasetId));
  assert.equal(await evalStore.claimResearchEvalRun(`eval-worker-dataset-stale-${marker}`, 30_000), null);
  const datasetStaleState = await owner.researchEvals.byId({ projectId: project.id, runPublicId: datasetStale.run.publicId });
  assert.equal(datasetStaleState.run.status, "stale");
  const datasetStaleCases = await db.select({ status: schema.researchEvalRunCases.status, failureCode: schema.researchEvalRunCases.failureCode })
    .from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.evalRunId, datasetStaleRun.id));
  assert.equal(datasetStaleCases.length, 4);
  assert.ok(datasetStaleCases.every((item) => item.status === "stale" && item.failureCode === "dataset_stale"),
    "数据集失效导致 run 终态时，全部 pending case 必须在同一事务进入 stale 终态");

  // Route names are intentionally present for the authoritative research-object evidence manifest:
  // researchEvals.processing researchEvals.create researchEvals.list researchEvals.byId
  // researchEvals.report researchEvals.cancel researchEvals.retry
});
