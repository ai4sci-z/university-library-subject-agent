import assert from "node:assert/strict";
import { test } from "node:test";
import { embedKnowledgeTexts, resolveKnowledgeEmbeddingConfig, type LLMConfig } from "../src/lib/llm.ts";

const baseConfig: LLMConfig = {
  provider: "OpenAI 兼容接口",
  modelName: "campus-chat",
  endpoint: "http://127.0.0.1:8000/v1",
  recallLimit: 8,
  temperature: 0.2,
  maxTokens: 1024,
  embeddingModel: "campus-bge"
};

test("knowledge embedding resolver binds the legacy channel to an immutable model version", () => {
  const resolved = resolveKnowledgeEmbeddingConfig(baseConfig, {
    LLM_API_KEY: "<TEST_ONLY_KEY>",
    LLM_EMBED_MODEL_VERSION: "campus-bge-sha256-20261004",
    LLM_EMBED_BATCH_SIZE: "4",
    LLM_EMBED_TIMEOUT_MS: "12000",
    LLM_EMBED_MAX_ATTEMPTS: "2"
  });
  assert.deepEqual(resolved, {
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:8000/v1",
    apiKey: "<TEST_ONLY_KEY>",
    model: "campus-bge",
    modelVersion: "campus-bge-sha256-20261004",
    batchSize: 4,
    timeoutMs: 12000,
    maxAttempts: 2
  });
  assert.equal(resolveKnowledgeEmbeddingConfig(baseConfig, {}), null);
});

test("knowledge embedding calls the shared strict adapter, retries transient errors, and restores input order", async () => {
  const calls: string[] = [];
  const delays: number[] = [];
  const resolvedConfig = resolveKnowledgeEmbeddingConfig(baseConfig, {
    LLM_API_KEY: "<TEST_ONLY_KEY>",
    LLM_EMBED_MODEL_VERSION: "campus-bge-v1",
    LLM_EMBED_BATCH_SIZE: "2",
    LLM_EMBED_MAX_ATTEMPTS: "2"
  });
  assert.ok(resolvedConfig);
  const result = await embedKnowledgeTexts(["甲", "乙"], baseConfig, {
    environment: { LLM_API_KEY: "<TEST_ONLY_KEY>", LLM_EMBED_MODEL_VERSION: "campus-bge-v1" },
    dependencies: { fetch: async (input, init) => {
      calls.push(String(input));
      if (calls.length === 1) return new Response("busy", { status: 503 });
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      assert.equal(body.model, "campus-bge");
      assert.deepEqual(body.input, ["甲", "乙"]);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer <TEST_ONLY_KEY>");
      return Response.json({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] }
        ]
      });
    },
    sleep: async (milliseconds) => { delays.push(milliseconds); },
    random: () => 0
    }
  });
  assert.deepEqual(result, [[1, 0], [0, 1]]);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [0]);
});
