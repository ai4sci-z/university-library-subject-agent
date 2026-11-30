import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ChatStreamDependencies } from "../src/api/chat-stream.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("真实 Hono 与 MySQL 对同一 requestId 的中断恢复只扣一次额度并只落一组消息", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "问答恢复集成测试只能运行在隔离库");
  const marker = randomUUID();
  const providerModel = `deterministic-recovery-${marker}`;
  const providerBaseUrl = "https://model.example.invalid/v1";
  const previous = {
    baseUrl: process.env.CUSTOM_LLM_BASE_URL,
    model: process.env.CUSTOM_LLM_MODEL,
    key: process.env.CUSTOM_LLM_API_KEY,
    includeStreamUsage: process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE
  };
  process.env.CUSTOM_LLM_BASE_URL = providerBaseUrl;
  process.env.CUSTOM_LLM_MODEL = providerModel;
  process.env.CUSTOM_LLM_API_KEY = "test-only-placeholder-not-a-provider-key";
  delete process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE;
  const [{ Hono }, honoAccess, chat, auth, llm, llmGuard, { db, pool }, schema, drizzle] = await Promise.all([
    import("hono"), import("../src/hono-access.ts"), import("../src/api/chat-stream.ts"),
    import("../src/api/auth.ts"), import("../src/lib/llm.ts"), import("../src/lib/llm-guard.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const userId = 986_701;
  const requestId = `recover-${marker}`;
  const sessionId = `session-${marker}`;
  const rawProviderSentinel = "RAW_PROVIDER_STREAM_SENTINEL_must_not_escape";
  const fetchRequests: { url: string; authorizationPresent: boolean; body: Record<string, unknown> }[] = [];
  const deterministicProviderFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body) as Record<string, unknown>
      : {};
    fetchRequests.push({
      url,
      authorizationPresent: Boolean(new Headers(init?.headers).get("authorization")),
      body
    });
    if (fetchRequests.length === 1) {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"id":"provider-partial","choices":[{"delta":{"content":"尚未完成的半段"},"finish_reason":null}]}\n\n'));
          setTimeout(() => controller.error(new Error(`fetch failed ${rawProviderSentinel}`)), 5);
        }
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (fetchRequests.length === 2) {
      return new Response([
        'data: {"id":"provider-complete","choices":[{"delta":{"content":"这是恢复后唯一的完整回答。"},"finish_reason":null}]}',
        'data: {"id":"provider-complete","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":9}}',
        "data: [DONE]",
        ""
      ].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    throw new Error("持久答案取回路径不应再次外呼供应商");
  };
  const dependencies: ChatStreamDependencies = {
    assertDailyQuota: llmGuard.assertDailyQuota,
    isLLMConfigured: async () => true,
    loadLLMConfig: async () => ({
      provider: "test", modelName: "deterministic", endpoint: "https://model.example.invalid/v1",
      recallLimit: 1, temperature: 0, maxTokens: 256, defaultModelId: "customer-openai"
    }),
    retrieveKnowledge: async () => [],
    planToolsByModel: async () => null,
    withLLMSlot: async (task) => task(),
    // 只替换最底层供应商网络；OpenAI SSE 解析、错误分类、模型链与 Hono 路由均走真实实现。
    chatCompletionStream: llm.createChatCompletionFetchTestAdapter(deterministicProviderFetch)
  };
  const app = new Hono();
  honoAccess.registerHonoRoute(app, "chatStream", chat.createChatStreamTestHandler(dependencies));
  await db.insert(schema.users).values({ id: userId, name: "问答恢复测试用户", email: `chat-recovery-${marker}@example.invalid`, role: "user" });
  await db.insert(schema.localUsers).values({
    userId, username: `chat-recovery-${marker}`, displayName: "问答恢复测试用户",
    email: `chat-recovery-${marker}@example.invalid`, role: "user", passwordHash: "integration-test-not-a-login-secret",
    status: "active", sessionVersion: 1, emailVerifiedAt: new Date()
  });
  const token = await auth.signToken(userId, "user", "问答恢复测试用户", 1);
  t.after(async () => {
    await db.delete(schema.llmCallLogs).where(drizzle.eq(schema.llmCallLogs.userId, userId));
    await db.delete(schema.llmCircuitEvents).where(drizzle.eq(schema.llmCircuitEvents.modelName, providerModel));
    await db.delete(schema.chatMessages).where(drizzle.eq(schema.chatMessages.userId, userId));
    await db.delete(schema.llmDailyQuota).where(drizzle.eq(schema.llmDailyQuota.userId, userId));
    await db.delete(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, userId));
    await db.delete(schema.users).where(drizzle.eq(schema.users.id, userId));
    if (previous.baseUrl === undefined) delete process.env.CUSTOM_LLM_BASE_URL; else process.env.CUSTOM_LLM_BASE_URL = previous.baseUrl;
    if (previous.model === undefined) delete process.env.CUSTOM_LLM_MODEL; else process.env.CUSTOM_LLM_MODEL = previous.model;
    if (previous.key === undefined) delete process.env.CUSTOM_LLM_API_KEY; else process.env.CUSTOM_LLM_API_KEY = previous.key;
    if (previous.includeStreamUsage === undefined) delete process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE; else process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE = previous.includeStreamUsage;
    await pool.end();
  });
  const post = () => app.request("http://localhost/api/chat/stream", {
    method: "POST",
    headers: { "content-type": "application/json", "x-local-auth-token": token },
    body: JSON.stringify({ question: "请回答自制测试问题", sessionId, requestId, modelId: "customer-openai" })
  });

  const first = await post();
  assert.equal(first.status, 200);
  const firstBody = await first.text();
  assert.match(firstBody, /尚未完成的半段/, "测试必须证明供应商已出首段后才断流");
  assert.match(firstBody, /event: error/);
  assert.doesNotMatch(firstBody, /event: done/);
  assert.doesNotMatch(firstBody, new RegExp(rawProviderSentinel), "SSE 错误不得返回供应商原始异常");
  let messages = await db.select().from(schema.chatMessages).where(drizzle.eq(schema.chatMessages.userId, userId));
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, "user");
  assert.equal(messages[0]?.deliveryStatus, "recoverable");
  assert.equal(messages.filter((row) => row.role === "assistant").length, 0, "半段草稿不能落成助手消息");
  assert.equal(Number((await db.select({ value: drizzle.sum(schema.llmDailyQuota.used) }).from(schema.llmDailyQuota)
    .where(drizzle.eq(schema.llmDailyQuota.userId, userId)))[0]?.value ?? 0), 1);
  let callLogs = await db.select().from(schema.llmCallLogs).where(drizzle.eq(schema.llmCallLogs.userId, userId));
  assert.equal(callLogs.length, 1);
  assert.equal(callLogs[0]?.status, "failed");
  assert.equal(callLogs[0]?.question, "[redacted]");
  assert.doesNotMatch(callLogs[0]?.failReason ?? "", new RegExp(rawProviderSentinel), "运行台账不得保存供应商原始异常");

  const second = await post();
  assert.equal(second.status, 200);
  const secondBody = await second.text();
  assert.match(secondBody, /event: done/);
  assert.match(secondBody, /这是恢复后唯一的完整回答/);
  messages = await db.select().from(schema.chatMessages).where(drizzle.eq(schema.chatMessages.userId, userId));
  assert.equal(messages.filter((row) => row.role === "user").length, 1);
  assert.equal(messages.filter((row) => row.role === "assistant").length, 1);
  assert.equal(messages.find((row) => row.role === "assistant")?.content, "这是恢复后唯一的完整回答。");
  assert.equal(Number((await db.select({ value: drizzle.sum(schema.llmDailyQuota.used) }).from(schema.llmDailyQuota)
    .where(drizzle.eq(schema.llmDailyQuota.userId, userId)))[0]?.value ?? 0), 1, "恢复请求不得二次扣减日额度");
  assert.equal(fetchRequests.length, 2);
  assert.deepEqual(fetchRequests.map((request) => request.url), [
    `${providerBaseUrl}/chat/completions`, `${providerBaseUrl}/chat/completions`
  ]);
  assert.equal(fetchRequests.every((request) => request.authorizationPresent), true, "真实适配器应构造服务端鉴权请求");
  assert.equal(fetchRequests.every((request) => !("stream_options" in request.body)), true,
    "未显式开启时，从注册表到真实供应商请求都不得附加流尾 usage 扩展");
  const persistedSnapshot = messages.map((row) => ({
    id: row.id, role: row.role, content: row.content,
    deliveryStatus: row.deliveryStatus, updatedAt: row.updatedAt.getTime()
  }));

  const third = await post();
  assert.equal(third.status, 200);
  const thirdBody = await third.text();
  assert.match(thirdBody, /event: replace/);
  assert.match(thirdBody, /这是恢复后唯一的完整回答/);
  assert.match(thirdBody, /"recovered":true/);
  assert.equal(fetchRequests.length, 2, "第三次请求必须只取持久答案，不得再次外呼");
  messages = await db.select().from(schema.chatMessages).where(drizzle.eq(schema.chatMessages.userId, userId));
  assert.equal(messages.length, 2, "重复取回答案不得重复写消息");
  assert.deepEqual(messages.map((row) => ({
    id: row.id, role: row.role, content: row.content,
    deliveryStatus: row.deliveryStatus, updatedAt: row.updatedAt.getTime()
  })), persistedSnapshot, "纯取回路径不得改写既有消息");
  assert.equal(messages.filter((row) => row.role === "user").length, 1);
  assert.equal(messages.filter((row) => row.role === "assistant").length, 1);
  assert.equal(Number((await db.select({ value: drizzle.sum(schema.llmDailyQuota.used) }).from(schema.llmDailyQuota)
    .where(drizzle.eq(schema.llmDailyQuota.userId, userId)))[0]?.value ?? 0), 1, "重复取回答案不得再次扣额度");
  callLogs = await db.select().from(schema.llmCallLogs).where(drizzle.eq(schema.llmCallLogs.userId, userId));
  assert.equal(callLogs.length, 2, "只有两次真实供应商尝试应写两条运行台账");
  assert.equal(callLogs.filter((row) => row.status === "failed").length, 1);
  assert.equal(callLogs.filter((row) => row.status === "success").length, 1);
});
