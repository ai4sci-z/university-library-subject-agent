import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  embedResearchTexts,
  isValidResearchEmbedding,
  reciprocalRankFusion,
  researchKeywordTerms,
  researchEmbeddingSpaceHash,
  ResearchEmbeddingError,
  resolveResearchEmbeddingConfig,
  type ResearchEmbeddingConfig
} from "../src/lib/research-embedding.ts";

function config(overrides: Partial<ResearchEmbeddingConfig> = {}): ResearchEmbeddingConfig {
  return {
    provider: "siliconflow",
    baseUrl: "https://api.siliconflow.cn/v1",
    apiKey: "unit-test-key",
    model: "BAAI/bge-m3",
    modelVersion: "BAAI/bge-m3@test",
    batchSize: 2,
    timeoutMs: 5_000,
    maxAttempts: 3,
    ...overrides
  };
}

test("科研 embedding 配置优先专用 SiliconFlow 并兼容 LLM_* 回退", () => {
  const dedicated = resolveResearchEmbeddingConfig({
    SILICONFLOW_API_KEY: "sf-key",
    SILICONFLOW_BASE_URL: "https://sf.example/v1/",
    RESEARCH_EMBED_MODEL: "BAAI/bge-large-zh-v1.5",
    RESEARCH_EMBED_MODEL_VERSION: "2026-08-05",
    LLM_API_KEY: "llm-key",
    LLM_BASE_URL: "https://llm.example/v1",
    LLM_EMBED_MODEL: "fallback"
  });
  assert.equal(dedicated?.provider, "siliconflow");
  assert.equal(dedicated?.apiKey, "sf-key");
  assert.equal(dedicated?.baseUrl, "https://sf.example/v1");
  assert.equal(dedicated?.model, "BAAI/bge-large-zh-v1.5");
  assert.equal(dedicated?.modelVersion, "2026-08-05");

  const fallback = resolveResearchEmbeddingConfig({
    LLM_API_KEY: "llm-key",
    LLM_BASE_URL: "https://llm.example/v1",
    LLM_EMBED_MODEL: "text-embedding-model"
  });
  assert.equal(fallback?.provider, "openai-compatible");
  assert.equal(fallback?.model, "text-embedding-model");
  assert.equal(resolveResearchEmbeddingConfig({ SILICONFLOW_API_KEY: "<请填写>" }), null);
});

test("dedicated campus embeddings override merchant settings without borrowing their credentials", () => {
  const dedicated = resolveResearchEmbeddingConfig({
    RESEARCH_EMBED_BASE_URL: "http://campus-embedding:8000/v1/",
    RESEARCH_EMBED_API_KEY: "fake-key-campus",
    RESEARCH_EMBED_MODEL: "campus-embed",
    RESEARCH_EMBED_MODEL_VERSION: "campus-embed-v2",
    SILICONFLOW_API_KEY: "fake-key-merchant",
    LLM_API_KEY: "fake-key-chat",
    LLM_BASE_URL: "https://merchant.example.invalid/v1"
  });
  assert.ok(dedicated);
  assert.equal(dedicated.provider, "openai-compatible");
  assert.equal(dedicated.baseUrl, "http://campus-embedding:8000/v1");
  assert.equal(dedicated.apiKey, "fake-key-campus");
  assert.equal(dedicated.model, "campus-embed");
  assert.equal(dedicated.modelVersion, "campus-embed-v2");
  const legacy = resolveResearchEmbeddingConfig({
    ["LLM_API_KEY"]: dedicated.apiKey, LLM_BASE_URL: dedicated.baseUrl,
    RESEARCH_EMBED_MODEL: dedicated.model, RESEARCH_EMBED_MODEL_VERSION: dedicated.modelVersion
  });
  assert.ok(legacy);
  assert.equal(researchEmbeddingSpaceHash(dedicated), researchEmbeddingSpaceHash(legacy));
});

test("incomplete or invalid dedicated embedding config cannot silently select a merchant", () => {
  const merchant = { SILICONFLOW_API_KEY: "fake-key-merchant", RESEARCH_EMBED_MODEL: "campus-embed" };
  for (const dedicated of [
    { RESEARCH_EMBED_BASE_URL: "http://campus-embedding:8000/v1" },
    { RESEARCH_EMBED_API_KEY: "fake-key-campus" },
    { RESEARCH_EMBED_BASE_URL: "<fill-me>", RESEARCH_EMBED_API_KEY: "fake-key-campus" },
    { RESEARCH_EMBED_BASE_URL: "http://campus-embedding:8000/v1", RESEARCH_EMBED_API_KEY: "<replace-key>" },
    { RESEARCH_EMBED_BASE_URL: "file:///tmp/embedding", RESEARCH_EMBED_API_KEY: "fake-key-campus" },
    { RESEARCH_EMBED_BASE_URL: "https://user:dummy-password@example.invalid/v1", RESEARCH_EMBED_API_KEY: "fake-key-campus" },
    { RESEARCH_EMBED_BASE_URL: "https://example.invalid/v1?token=placeholder", RESEARCH_EMBED_API_KEY: "fake-key-campus" },
    { RESEARCH_EMBED_BASE_URL: "https://example.invalid/v1#fragment", RESEARCH_EMBED_API_KEY: "fake-key-campus" }
  ]) assert.equal(resolveResearchEmbeddingConfig({ ...merchant, ...dedicated }), null);
  assert.equal(resolveResearchEmbeddingConfig({ RESEARCH_EMBED_BASE_URL: "http://campus-embedding:8000/v1",
    RESEARCH_EMBED_API_KEY: "fake-key-campus" }), null);
  assert.equal(resolveResearchEmbeddingConfig({ ...merchant, RESEARCH_EMBED_BASE_URL: "", RESEARCH_EMBED_API_KEY: " " })?.provider,
    "siliconflow");
});

test("向量空间哈希绑定规范地址和模型版本，不随凭证或批次设置变化", () => {
  const original = config();
  const hash = researchEmbeddingSpaceHash(original);
  assert.equal(hash, createHash("sha256").update(JSON.stringify([
    original.provider, original.baseUrl, original.model, original.modelVersion
  ])).digest("hex"));
  assert.equal(researchEmbeddingSpaceHash(config({ baseUrl: "https://API.SILICONFLOW.CN:443/v1/" })), hash);
  assert.equal(researchEmbeddingSpaceHash(config({ apiKey: "rotated-test-key", batchSize: 1, maxAttempts: 1, timeoutMs: 10_000 })), hash);
  for (const changed of [
    { baseUrl: "https://another-service.invalid/v1" },
    { baseUrl: "https://api.siliconflow.cn/v2" },
    { provider: "openai-compatible" as const },
    { model: "another-model" },
    { modelVersion: "new-version" }
  ]) {
    assert.notEqual(researchEmbeddingSpaceHash(config(changed)), hash);
  }
  assert.throws(() => researchEmbeddingSpaceHash(config({ baseUrl: "not-a-url" })),
    (error: unknown) => error instanceof ResearchEmbeddingError && error.category === "bad_request");
});

test("OpenAI-compatible adapter 批量调用并按 index 复原顺序", async () => {
  const calls: Array<{ url: string; authorization: string | null; input: string[] }> = [];
  const result = await embedResearchTexts(["甲", "乙", "丙"], {
    config: config(),
    dependencies: {
      fetch: async (input, init) => {
        const request = JSON.parse(String(init?.body)) as { input: string[] };
        calls.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          input: request.input
        });
        return Response.json({
          data: request.input.map((_, index) => ({ index, embedding: [index + calls.length, calls.length] })).reverse()
        });
      }
    }
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((item) => item.input), [["甲", "乙"], ["丙"]]);
  assert.ok(calls.every((item) => item.url === "https://api.siliconflow.cn/v1/embeddings"));
  assert.ok(calls.every((item) => item.authorization === "Bearer unit-test-key"));
  assert.deepEqual(result.vectors, [[1, 1], [2, 1], [2, 2]]);
  assert.equal(result.dimensions, 2);
  assert.equal(result.attempts, 2);
});

test("adapter 对 429 做带抖动重试，对响应数量、index、维度和有限数做严格校验", async () => {
  let calls = 0;
  const delays: number[] = [];
  const retried = await embedResearchTexts(["重试"], {
    config: config({ batchSize: 1 }),
    dependencies: {
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? new Response("rate limited", { status: 429, headers: { "retry-after": "0" } })
          : Response.json({ data: [{ index: 0, embedding: [0.5, 0.25] }] });
      },
      sleep: async (milliseconds) => { delays.push(milliseconds); },
      random: () => 0.5
    }
  });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [0]);
  assert.deepEqual(retried.vectors, [[0.5, 0.25]]);

  for (const payload of [
    { data: [] },
    { data: [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [3, 4] }] },
    { data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [3] }] },
    { data: [{ index: 0, embedding: [1, null] }] },
    { data: [{ index: 0, embedding: [] }] },
    { data: [{ index: 0, embedding: [0, -0] }] },
    { data: [{ index: 0, embedding: ["1", 2] }] },
    { data: [{ index: 0, embedding: { 0: 1, 1: 2, length: 2 } }] }
  ]) {
    let invalidCalls = 0;
    await assert.rejects(
      embedResearchTexts(payload.data.length === 2 ? ["a", "b"] : ["a"], {
        config: config(),
        dependencies: { fetch: async () => { invalidCalls += 1; return Response.json(payload); } }
      }),
      (error: unknown) => error instanceof ResearchEmbeddingError && error.category === "bad_response" && !error.retryable
    );
    assert.equal(invalidCalls, 1, "畸形响应不得重试或消耗更多上游请求");
  }
});

test("向量校验拒绝空、零、稀疏、非有限数和错误维度，同时保留有限极值", () => {
  for (const value of [
    null, {}, "[1,2]", [], [0, -0], [1, "2"], [1, null], [1, undefined],
    [1, NaN], [1, Infinity], [1, -Infinity], new Array(2), [, 1], new Float32Array([1, 2]),
    Array.from({ length: 65_537 }, () => 1)
  ]) {
    assert.equal(isValidResearchEmbedding(value), false);
  }
  assert.equal(isValidResearchEmbedding([1, 2], 3), false);
  assert.equal(isValidResearchEmbedding([1, 2], 0), false);
  assert.equal(isValidResearchEmbedding([1, 2], NaN), false);
  assert.equal(isValidResearchEmbedding([0, 1], 2), true);
  assert.equal(isValidResearchEmbedding([Number.MAX_VALUE, -Number.MAX_VALUE], 2), true);
  assert.equal(isValidResearchEmbedding([Number.MIN_VALUE, 0], 2), true);
});

test("adapter 拒绝同一调用各批次的向量维度漂移", async () => {
  let calls = 0;
  await assert.rejects(embedResearchTexts(["甲", "乙"], {
    config: config({ batchSize: 1 }),
    dependencies: {
      fetch: async () => {
        calls += 1;
        return Response.json({ data: [{ index: 0, embedding: calls === 1 ? [1, 0] : [1, 0, 0] }] });
      }
    }
  }), (error: unknown) => error instanceof ResearchEmbeddingError && error.category === "bad_response");
  assert.equal(calls, 2);
});

test("退避期间控制回调取消后不再外发请求，异常原样透传", async () => {
  for (const sentinel of [new ResearchEmbeddingError("rate_limit", true), { code: "cancelled" }, undefined]) {
    let cancelled = false;
    let fetchCalls = 0;
    let controlCalls = 0;
    let sleeps = 0;
    await assert.rejects(embedResearchTexts(["private-retry-input"], {
      config: config({ maxAttempts: 3 }),
      beforeAttempt: async () => {
        controlCalls += 1;
        if (cancelled) throw sentinel;
      },
      dependencies: {
        fetch: async () => {
          fetchCalls += 1;
          return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
        },
        sleep: async () => { sleeps += 1; cancelled = true; }
      }
    }), (error: unknown) => error === sentinel);
    assert.equal(fetchCalls, 1);
    assert.equal(controlCalls, 2);
    assert.equal(sleeps, 1);
  }
});

test("adapter 错误不包含正文、上游响应或 API key", async () => {
  const secretText = "尚未公开的论文正文";
  const apiKey = "do-not-log-this-key";
  await assert.rejects(
    embedResearchTexts([secretText], {
      config: config({ apiKey, maxAttempts: 1 }),
      dependencies: {
        fetch: async () => new Response(`server echoed ${secretText} ${apiKey}`, { status: 401 })
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof ResearchEmbeddingError);
      assert.equal(error.category, "auth");
      assert.doesNotMatch(String(error), new RegExp(secretText));
      assert.doesNotMatch(String(error), new RegExp(apiKey));
      return true;
    }
  );
});

test("RRF 对关键词与向量列表做确定性融合，中文检索项稳定", () => {
  const first = reciprocalRankFusion({ keywordChunkIds: [3, 1, 2, 2], vectorChunkIds: [2, 3, 4], k: 60 });
  const second = reciprocalRankFusion({ keywordChunkIds: [3, 1, 2, 2], vectorChunkIds: [2, 3, 4], k: 60 });
  assert.deepEqual(first, second);
  assert.deepEqual(first.map((item) => item.chunkId), [3, 2, 1, 4]);
  assert.deepEqual(researchKeywordTerms("恢复 checkpoint 与 Evidence-42"), [
    "恢复", "checkpoint", "与", "evidence-42"
  ]);
});
