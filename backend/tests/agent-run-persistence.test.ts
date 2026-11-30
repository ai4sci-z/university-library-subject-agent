import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("Agent Run 幂等、CAS 租约、崩溃接管、事件重放和取消持久化", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Agent 集成测试只能运行在隔离库");
  const [{ db, pool }, schema, drizzle, store, loop, { appRouter }] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/agent-run-store.ts"),
    import("../src/lib/agent-loop.ts"),
    import("../src/api/root.ts")
  ]);
  const createdIds: number[] = [];
  t.after(async () => {
    if (createdIds.length) {
      await db.delete(schema.agentRunEvents).where(drizzle.inArray(schema.agentRunEvents.runId, createdIds));
      await db.delete(schema.agentRunSteps).where(drizzle.inArray(schema.agentRunSteps.runId, createdIds));
      await db.delete(schema.agentRuns).where(drizzle.inArray(schema.agentRuns.id, createdIds));
    }
    await pool.end();
  });

  const requestKey = randomUUID();
  const first = await store.startAgentRun({
    userId: 990001, requestKey, sessionId: `agent-test-${requestKey}`, goal: "推荐工学期刊", subject: "工学", plannedTools: ["journals"]
  });
  createdIds.push(first.row.id);
  const second = await store.startAgentRun({
    userId: 990001, requestKey, sessionId: `agent-test-${requestKey}`, goal: "推荐工学期刊", subject: "工学", plannedTools: ["journals"]
  });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.row.id, first.row.id);
  await assert.rejects(store.startAgentRun({
    userId: 990001, requestKey, sessionId: "不同会话", goal: "不同目标", plannedTools: []
  }), /同一请求标识不能用于不同/);

  assert.equal(await store.claimAgentLease(first.row.id, "worker-a", 30_000), true);
  assert.equal(await store.claimAgentLease(first.row.id, "worker-b", 30_000), false, "有效租约不可被其他 worker 抢走");
  const runA = await store.findAgentRunById(first.row.id);
  assert.ok(runA);
  const abandoned = await store.beginAgentStep({
    run: runA!, owner: "worker-a", kind: "tool", actionName: "journals",
    actionHash: "a".repeat(64), args: { query: "测试" }
  });
  await db.update(schema.agentRuns).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(drizzle.eq(schema.agentRuns.id, first.row.id));
  assert.equal(await store.claimAgentLease(first.row.id, "worker-b", 30_000), true, "过期租约可被接管");
  const [abandonedAfter] = await db.select().from(schema.agentRunSteps).where(drizzle.eq(schema.agentRunSteps.id, abandoned.id));
  assert.equal(abandonedAfter?.status, "failed");
  assert.equal(abandonedAfter?.errorCategory, "worker_lost");
  await store.releaseAgentLease(first.row.id, "worker-b");

  await loop.executeAgentRun(first.row.id, {
    owner: "worker-c",
    executeTool: async () => ({ tool: "journals", label: "期刊导航库", lines: ["《隔离测试学报》"], citations: [] })
  });
  const completed = await store.findAgentRunById(first.row.id);
  assert.equal(completed?.status, "completed");
  assert.equal(completed?.terminationReason, "completed");
  assert.match(completed?.answer ?? "", /隔离测试学报/);
  const steps = await db.select().from(schema.agentRunSteps).where(drizzle.eq(schema.agentRunSteps.runId, first.row.id));
  assert.ok(steps.some((step) => step.ordinal === 1 && step.attempt === 2 && step.status === "completed"));
  assert.ok(steps.some((step) => step.kind === "finish" && step.status === "completed"));

  const eventsPage1 = await store.agentEventsAfter(first.row.id, 0, 2);
  assert.equal(eventsPage1.length, 2);
  const eventsPage2 = await store.agentEventsAfter(first.row.id, eventsPage1.at(-1)!.id, 200);
  assert.ok(eventsPage2.length > 0);
  assert.ok(eventsPage2.every((event) => event.id > eventsPage1.at(-1)!.id));
  assert.ok(eventsPage2.some((event) => event.type === "done"));

  const cancellable = await store.startAgentRun({
    userId: 990001, requestKey: randomUUID(), sessionId: `agent-cancel-${requestKey}`, goal: "查资源", plannedTools: ["resources"]
  });
  createdIds.push(cancellable.row.id);
  const cancelled = await store.cancelOwnedAgentRun(cancellable.row.publicId, 990001);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.row?.status, "cancelled");
  assert.equal(await store.claimAgentLease(cancellable.row.id, "worker-after-cancel", 30_000), false);
  const cancelledAgain = await store.cancelOwnedAgentRun(cancellable.row.publicId, 990001);
  assert.equal(cancelledAgain.cancelled, false, "取消必须幂等");

  const midFlight = await store.startAgentRun({
    userId: 990001, requestKey: randomUUID(), sessionId: `agent-midflight-${requestKey}`,
    goal: "执行中取消", plannedTools: ["resources"]
  });
  createdIds.push(midFlight.row.id);
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => { releaseTool = resolve; });
  const running = loop.executeAgentRun(midFlight.row.id, {
    owner: "worker-midflight",
    executeTool: async () => {
      await toolGate;
      return { tool: "resources", label: "资源库", lines: ["不应写入终稿"], citations: [] };
    }
  });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const [activeStep] = await db.select().from(schema.agentRunSteps).where(drizzle.and(
      drizzle.eq(schema.agentRunSteps.runId, midFlight.row.id), drizzle.eq(schema.agentRunSteps.status, "running")
    )).limit(1);
    if (activeStep) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const cancelledMidFlight = await store.cancelOwnedAgentRun(midFlight.row.publicId, 990001);
  assert.equal(cancelledMidFlight.cancelled, true);
  releaseTool();
  await running;
  const midFlightAfter = await store.findAgentRunById(midFlight.row.id);
  assert.equal(midFlightAfter?.status, "cancelled");
  assert.equal(midFlightAfter?.answer, null, "取消后的工具结果不得覆盖终态");
  const [cancelledStep] = await db.select().from(schema.agentRunSteps).where(drizzle.eq(schema.agentRunSteps.runId, midFlight.row.id));
  assert.equal(cancelledStep?.status, "cancelled");

  const started = await store.startAgentRun({
    userId: 990002, requestKey: randomUUID(), sessionId: `agent-empty-${Date.now()}`,
    goal: "没有结果的测试", plannedTools: ["journals", "resources"]
  });
  createdIds.push(started.row.id);
  await loop.executeAgentRun(started.row.id, { owner: "worker-empty", executeTool: async () => null });
  const failed = await store.findAgentRunById(started.row.id);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.terminationReason, "no_progress");
  assert.equal(failed?.toolCallCount, 2);

  const recoverOnStartup = await store.startAgentRun({
    userId: 990005, requestKey: randomUUID(), sessionId: `agent-recover-${Date.now()}`,
    goal: "启动恢复扫描测试", plannedTools: []
  });
  createdIds.push(recoverOnStartup.row.id);
  const recoveredCount = await loop.recoverAgentRuns();
  assert.ok(recoveredCount >= 1);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const current = await store.findAgentRunById(recoverOnStartup.row.id);
    if (current?.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await store.findAgentRunById(recoverOnStartup.row.id))?.status, "completed", "启动扫描必须自动恢复 pending 任务");

  const apiUser = { id: 990003, name: "Agent API 测试用户", role: "user" as const };
  const caller = appRouter.createCaller({ user: apiUser, authMethod: "local", requestId: randomUUID(), clientAddressHash: "test" });
  const apiRequestKey = randomUUID();
  const apiStarted = await caller.agentRuns.start({
    requestKey: apiRequestKey, sessionId: `agent-api-${Date.now()}`, goal: "一个无需平台工具的确定性任务"
  });
  assert.equal(apiStarted.created, true);
  const apiAgain = await caller.agentRuns.start({
    requestKey: apiRequestKey, sessionId: apiStarted.run.sessionId, goal: "一个无需平台工具的确定性任务"
  });
  assert.equal(apiAgain.created, false);
  assert.equal(apiAgain.run.id, apiStarted.run.id);
  await assert.rejects(caller.agentRuns.start({
    requestKey: apiRequestKey, sessionId: "same-request-key", goal: "不得覆盖原任务"
  }), /同一请求标识不能用于不同/);
  const apiInternal = await store.findOwnedAgentRun(apiStarted.run.id, apiUser.id);
  assert.ok(apiInternal);
  createdIds.push(apiInternal!.id);

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const status = await caller.agentRuns.status({ id: apiStarted.run.id });
    if (["completed", "failed", "cancelled"].includes(status.run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const apiStatus = await caller.agentRuns.status({ id: apiStarted.run.id });
  assert.equal(apiStatus.run.status, "completed");
  assert.equal("leaseOwner" in apiStatus.run, false, "API 不得暴露内部租约");
  const apiEvents = await caller.agentRuns.events({ id: apiStarted.run.id, afterId: 0, limit: 100 });
  assert.equal(apiEvents.terminal, true);
  assert.ok(apiEvents.items.some((event) => event.type === "done"));
  const apiList = await caller.agentRuns.list({ sessionId: apiStarted.run.sessionId, limit: 10 });
  assert.ok(apiList.items.some((item) => item.id === apiStarted.run.id));
  const apiCancel = await caller.agentRuns.cancel({ id: apiStarted.run.id });
  assert.equal(apiCancel.cancelled, false, "终态取消必须幂等且不得覆盖 completed");

  const otherCaller = appRouter.createCaller({
    user: { id: 990004, name: "其他用户", role: "user" }, authMethod: "local", requestId: randomUUID(), clientAddressHash: "test"
  });
  await assert.rejects(otherCaller.agentRuns.status({ id: apiStarted.run.id }), /Agent 任务不存在/);
  await assert.rejects(otherCaller.agentRuns.events({ id: apiStarted.run.id, afterId: 0, limit: 10 }), /Agent 任务不存在/);
});
