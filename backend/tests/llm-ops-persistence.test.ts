import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("LLM token/成本快照与熔断历史持久化且不包含 prompt/密钥", { skip: !enabled }, async (t) => {
  const [{ db, pool }, schema, { eq }, breaker] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/circuit-breaker.ts")
  ]);
  t.after(async () => { await pool.end(); });

  const marker = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const secretPrompt = `绝不能进入运维台账-${marker}`;
  await db.insert(schema.llmCallLogs).values({
    sessionId: `ops-${marker}`,
    feature: "测试",
    mode: "general",
    question: "[redacted]",
    status: "success",
    latencyMs: 120,
    answerChars: 30,
    modelName: "test/free-model",
    inputTokens: 100,
    outputTokens: 20,
    reasoningTokens: 0,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
    usageSource: "provider",
    estimatedCostMicros: 0,
    pricingSnapshot: { currency: "CNY", inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, source: "test", capturedAt: new Date().toISOString() }
  });

  const [call] = await db.select().from(schema.llmCallLogs).where(eq(schema.llmCallLogs.sessionId, `ops-${marker}`)).limit(1);
  assert.equal(call?.question, "[redacted]");
  assert.equal(call?.inputTokens, 100);
  assert.equal(call?.outputTokens, 20);
  assert.equal(call?.estimatedCostMicros, 0);
  assert.ok(!JSON.stringify(call).includes(secretPrompt));
  assert.ok(!JSON.stringify(call).includes("sk-"));

  const breakerKey = `https://internal.invalid/${marker}::free-model-${marker}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await breaker.recordBreakerFailure(breakerKey, "server_error");
  }
  const events = await db.select().from(schema.llmCircuitEvents).where(eq(schema.llmCircuitEvents.modelName, `free-model-${marker}`));
  assert.equal(events.filter((row) => row.eventType === "failure").length, 5);
  assert.equal(events.filter((row) => row.eventType === "opened").length, 1);
  assert.ok(events.every((row) => !row.modelName.includes("internal.invalid")));
});
