import assert from "node:assert/strict";
import { test } from "node:test";
import { createSourceAcceptanceFixture, sourceDatabaseEnabled } from "./fixtures/source-acceptance.ts";

test("SW11/21 real database source ownership, durable history, graph evidence and withdrawal", { skip: !sourceDatabaseEnabled() }, async (t) => {
  const fixture = await createSourceAcceptanceFixture();
  t.after(fixture.cleanup);
  const { appRouter } = await import("../src/api/root.ts");
  const { eq, sql } = await import("drizzle-orm");
  const { db, schema, accounts, resourceId, expertId, documentId, citationId, content } = fixture;
  const caller = (index: number) => appRouter.createCaller({ user: { ...accounts[index]!, name: "来源验收" }, authMethod: "local" });
  const owner = caller(0);
  await t.test("本地 OpenAI 协议夹具通过真实 SSE 与落库，刷新重放不再次调用适配器", async () => {
    const previous = Object.fromEntries(["CUSTOM_LLM_BASE_URL", "CUSTOM_LLM_MODEL", "CUSTOM_LLM_API_KEY"].map((key) => [key, process.env[key]]));
    process.env.CUSTOM_LLM_BASE_URL = "https://sources-protocol.example.invalid/v1";
    process.env.CUSTOM_LLM_MODEL = "sources-protocol-fixture";
    process.env.CUSTOM_LLM_API_KEY = "test-only-placeholder-not-a-provider-key";
    try {
      const { Hono } = await import("hono");
      const { createChatStreamTestHandler } = await import("../src/api/chat-stream.ts");
      const { registerHonoRoute } = await import("../src/hono-access.ts");
      const { signToken } = await import("../src/api/auth.ts");
      const { createChatCompletionFetchTestAdapter } = await import("../src/lib/llm.ts");
      let requests = 0;
      const adapter = createChatCompletionFetchTestAdapter(async (input) => {
        assert.equal(String(input), "https://sources-protocol.example.invalid/v1/chat/completions");
        requests++;
        return new Response('data: {"choices":[{"delta":{"content":"协议夹具回答[1]。"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
      });
      const app = new Hono();
      registerHonoRoute(app, "chatStream", createChatStreamTestHandler({
        assertDailyQuota: async () => ({ used: 1, quota: 50 }), isLLMConfigured: async () => true,
        loadLLMConfig: async () => ({ provider: "test", modelName: "sources-protocol-fixture", endpoint: "https://sources-protocol.example.invalid/v1", recallLimit: 1, temperature: 0, maxTokens: 256, defaultModelId: "customer-openai" }),
        retrieveKnowledge: async () => [{ documentId, documentTitle: fixture.title, content }],
        planToolsByModel: async () => null, withLLMSlot: async (task) => task(), chatCompletionStream: adapter
      }));
      const token = await signToken(accounts[0]!.id, "user", "来源验收", 1);
      const post = async (turn: number) => {
        const response = await app.request("http://localhost/api/chat/stream", {
          method: "POST", headers: { "content-type": "application/json", "x-local-auth-token": token },
          body: JSON.stringify({ question: turn === 1 ? "请解释自制段落的定义" : "请补充上述定义的说明", sessionId: `stream-${fixture.sessionId}`, requestId: `stream-${fixture.sessionId}-${turn}`, modelId: "customer-openai", webSearch: false })
        });
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.match(body, /event: done/);
        const done = body.split("\n\n").find((frame) => frame.startsWith("event: done"));
        const data = JSON.parse(done!.split("data: ")[1]!);
        assert.equal(data.citations[0].sourceId, citationId);
        assert.equal(data.citations[0].source, undefined, "public stream must not serialize internal provenance records");
        return data;
      };
      await post(1);
      await post(2);
      const recovered = await post(1);
      assert.equal(recovered.recovered, true);
      assert.equal(requests, 2);
      const history = await owner.chat.history({ sessionId: `stream-${fixture.sessionId}` });
      assert.equal(history.items.filter((item) => item.role === "assistant").length, 2);
      assert.ok(history.items.filter((item) => item.role === "assistant").every((item) => item.citations[0]?.sourceId === citationId));
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  const before = await db.select({ count: sql<number>`count(*)` }).from(schema.chatMessages);
  const source = await owner.chat.source({ sourceId: citationId });
  assert.equal(source.excerpt, content);
  assert.doesNotMatch(JSON.stringify(source), /private-must-not-escape|embedding|errorMessage/);
  const history = await owner.chat.history({ sessionId: fixture.sessionId });
  assert.equal(history.items.filter((item) => item.role === "assistant").length, 2);
  assert.ok(history.items.filter((item) => item.role === "assistant").every((item) => item.citations[0]?.sourceId === citationId));
  for (const index of [1, 2, 3]) await assert.rejects(caller(index).chat.source({ sourceId: citationId }), { code: "NOT_FOUND" });
  await assert.rejects(appRouter.createCaller({ user: null, authMethod: null }).chat.source({ sourceId: citationId }), { code: "UNAUTHORIZED" });
  await assert.rejects(owner.chat.source({ sourceId: "f".repeat(64) }), { code: "NOT_FOUND" });
  const base = { sourceType: "resource" as const, sourceId: String(resourceId) };
  const direct = await owner.graph.edgeEvidence({ ...base, targetType: "subject", targetId: "哲学" });
  const inferred = await owner.graph.edgeEvidence({ ...base, targetType: "expert", targetId: String(expertId) });
  assert.equal(direct.items.length, 1, "双向存储不得重复展示依据");
  assert.equal(direct.items[0]!.evidenceId, `resources.${resourceId}.subject`);
  assert.equal(inferred.items[0]!.evidenceType, "field_match");
  assert.match(inferred.items[0]!.evidenceText, /推断/);
  assert.equal(inferred.items[0]!.detailUrl, `/resources/db-resource-${resourceId}`);
  assert.doesNotMatch(JSON.stringify(inferred), /private@example/);
  assert.equal((await owner.resources.byId({ id: resourceId })).title, "来源测试资源");
  for (const databaseType of ["journal", "database", "repository", "platform"] as const) {
    await db.update(schema.subjectDatabases).set({ databaseType }).where(eq(schema.subjectDatabases.id, fixture.catalogId));
    const catalogSource = await owner.chat.source({ sourceId: fixture.catalogCitationId });
    assert.equal(catalogSource.detailUrl, `/journals/db-journal-${fixture.catalogId}`);
    assert.equal((await owner.databases.byId({ id: fixture.catalogId })).databaseType, databaseType);
  }
  await db.update(schema.subjectDatabases).set({ status: "archived" }).where(eq(schema.subjectDatabases.id, fixture.catalogId));
  await assert.rejects(owner.chat.source({ sourceId: fixture.catalogCitationId }), { code: "NOT_FOUND" });
  await assert.rejects(owner.databases.byId({ id: fixture.catalogId }), { code: "NOT_FOUND" });

  await db.update(schema.knowledgeChunks).set({ content: "内容已替换" }).where(eq(schema.knowledgeChunks.documentId, documentId));
  await assert.rejects(owner.chat.source({ sourceId: citationId }), { code: "NOT_FOUND" });
  await db.update(schema.knowledgeChunks).set({ content }).where(eq(schema.knowledgeChunks.documentId, documentId));
  await db.update(schema.knowledgeDocuments).set({ ingestStatus: "pending" }).where(eq(schema.knowledgeDocuments.id, documentId));
  await assert.rejects(owner.chat.source({ sourceId: citationId }), { code: "NOT_FOUND" });
  await db.update(schema.resources).set({ status: "archived" }).where(eq(schema.resources.id, resourceId));
  assert.deepEqual(await owner.graph.edgeEvidence({ ...base, targetType: "subject", targetId: "哲学" }), { items: [] });
  assert.equal(await owner.graph.nodeDetail({ nodeType: "resource", entityId: String(resourceId) }), null);
  assert.deepEqual(await db.select({ count: sql<number>`count(*)` }).from(schema.chatMessages), before, "来源读取和拒绝均不得改写历史");
});
