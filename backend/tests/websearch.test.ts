import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWebSearchClient,
  shouldSurfacePartialSearchNotice,
  type WebSearchClientOptions
} from "../src/lib/websearch.ts";

test("部分引擎失败但已有充分可核验结果时不向用户展示降级噪音", () => {
  assert.equal(shouldSurfacePartialSearchNotice("degraded", 10), false);
  assert.equal(shouldSurfacePartialSearchNotice("degraded", 2), false);
  assert.equal(shouldSurfacePartialSearchNotice("degraded", 1), true);
  assert.equal(shouldSurfacePartialSearchNotice("failed", 0), false);
});

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function clientWith(
  fetchImpl: WebSearchClientOptions["fetchImpl"],
  overrides: Partial<WebSearchClientOptions> = {}
) {
  return createWebSearchClient({
    endpoint: "http://search.test",
    fetchImpl,
    timeoutMs: 50,
    maxAttempts: 3,
    retryBaseMs: 100,
    random: () => 0.5,
    sleep: async () => undefined,
    breakerFailureThreshold: 3,
    breakerCooldownMs: 1_000,
    ...overrides
  });
}

test("200 非空结果返回 ok，并按 academic intent 选择 science 类别", async () => {
  let requestedUrl = "";
  const client = clientWith(async (input) => {
    requestedUrl = String(input);
    return jsonResponse({
      results: [{ title: "A Survey", url: "https://arxiv.org/abs/1234.5678", content: "survey abstract" }],
      unresponsive_engines: []
    });
  });

  const result = await client.search("world model", { intent: "academic", limit: 5 });

  assert.equal(result.status, "ok");
  assert.deepEqual(result.results, [{
    title: "A Survey",
    url: "https://arxiv.org/abs/1234.5678",
    snippet: "survey abstract"
  }]);
  assert.equal(result.metadata.category, "science");
  assert.equal(result.metadata.attempts, 1);
  assert.equal(result.metadata.retryCount, 0);
  assert.deepEqual(result.metadata.unresponsiveEngines, []);
  assert.equal(new URL(requestedUrl).searchParams.get("categories"), "science");
});

test("200 无结果且无引擎异常返回真实 empty", async () => {
  const client = clientWith(async () => jsonResponse({ results: [], unresponsive_engines: [] }));

  const result = await client.search("no such topic", { intent: "general" });

  assert.equal(result.status, "empty");
  assert.deepEqual(result.results, []);
  assert.equal(result.metadata.category, "general");
  assert.equal(result.metadata.errorCategory, undefined);
});

test("200 空结果但有 unresponsive_engines 返回 degraded 并保留结构化原因", async () => {
  const client = clientWith(async () => jsonResponse({
    results: [],
    unresponsive_engines: [
      ["brave", "too many requests"],
      ["duckduckgo", "CAPTCHA"]
    ]
  }));

  const result = await client.search("latest model", { intent: "current" });

  assert.equal(result.status, "degraded");
  assert.deepEqual(result.metadata.unresponsiveEngines, [
    { engine: "brave", reason: "too many requests" },
    { engine: "duckduckgo", reason: "CAPTCHA" }
  ]);
  assert.equal(result.metadata.errorCategory, "upstream_degraded");
});

test("综合引擎全部受限时可转向 science，真实空结果不触发兜底", async () => {
  const requestedCategories: string[] = [];
  const client = clientWith(async (input) => {
    const category = new URL(String(input)).searchParams.get("categories") ?? "";
    requestedCategories.push(category);
    if (category === "general") return jsonResponse({ results: [], unresponsive_engines: [["brave", "timeout"]] });
    return jsonResponse({ results: [{ title: "Crossref result", url: "https://doi.org/10.1234/example" }], unresponsive_engines: [] });
  });
  const recovered = await client.search("高校图书馆", { intent: "general", academicFallback: true });
  assert.equal(recovered.status, "degraded");
  assert.equal(recovered.results.length, 1);
  assert.equal(recovered.metadata.category, "science");
  assert.equal(recovered.metadata.fallbackFrom, "general");
  assert.deepEqual(requestedCategories, ["general", "science"]);

  requestedCategories.length = 0;
  const trulyEmpty = clientWith(async (input) => {
    requestedCategories.push(new URL(String(input)).searchParams.get("categories") ?? "");
    return jsonResponse({ results: [], unresponsive_engines: [] });
  });
  const empty = await trulyEmpty.search("不存在的主题", { intent: "general", academicFallback: true });
  assert.equal(empty.status, "empty");
  assert.deepEqual(requestedCategories, ["general"]);
});

test("429 尊重 Retry-After 后重试", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const client = clientWith(async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "2" });
    return jsonResponse({ results: [{ title: "Recovered", url: "https://example.com", content: "ok" }] });
  }, { sleep: async (ms) => { sleeps.push(ms); } });

  const result = await client.search("query");

  assert.equal(result.status, "ok");
  assert.equal(result.metadata.attempts, 2);
  assert.deepEqual(sleeps, [2_000]);
  assert.deepEqual(result.metadata.failures.map((failure) => failure.category), ["rate_limited"]);
});

test("400 参数错误不重试", async () => {
  let calls = 0;
  const client = clientWith(async () => {
    calls += 1;
    return jsonResponse({ message: "bad request" }, 400);
  });

  const result = await client.search("query");

  assert.equal(result.status, "failed");
  assert.equal(result.metadata.errorCategory, "http_4xx");
  assert.equal(result.metadata.attempts, 1);
  assert.equal(calls, 1);
});

test("5xx 使用指数退避与 jitter 后恢复", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const client = clientWith(async () => {
    calls += 1;
    if (calls < 3) return jsonResponse({ message: "upstream error" }, 503);
    return jsonResponse({ results: [{ title: "Recovered", url: "https://example.com", content: "ok" }] });
  }, { sleep: async (ms) => { sleeps.push(ms); } });

  const result = await client.search("query");

  assert.equal(result.status, "ok");
  assert.equal(result.metadata.attempts, 3);
  assert.deepEqual(sleeps, [50, 100]);
  assert.deepEqual(result.metadata.failures.map((failure) => failure.category), ["server_error", "server_error"]);
});

test("网络超时经过退避后可恢复", async () => {
  let calls = 0;
  const client = clientWith(async (_input, init) => {
    calls += 1;
    if (calls > 1) return jsonResponse({ results: [{ title: "Recovered", url: "https://example.com" }] });
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "AbortError")), { once: true });
    });
  }, { timeoutMs: 5 });

  const result = await client.search("query");

  assert.equal(result.status, "ok");
  assert.equal(result.metadata.attempts, 2);
  assert.equal(result.metadata.failures[0]?.category, "timeout");
});

test("连续失败打开熔断，冷却后只放行半开探测并在成功后关闭", async () => {
  let now = 10_000;
  let calls = 0;
  const client = clientWith(async () => {
    calls += 1;
    if (calls <= 2) return jsonResponse({ message: "unavailable" }, 503);
    return jsonResponse({ results: [{ title: "Recovered", url: "https://example.com" }] });
  }, {
    maxAttempts: 1,
    breakerFailureThreshold: 2,
    breakerCooldownMs: 1_000,
    now: () => now
  });

  const first = await client.search("query");
  const second = await client.search("query");
  const blocked = await client.search("query");

  assert.equal(first.status, "failed");
  assert.equal(second.status, "failed");
  assert.equal(second.metadata.circuit, "open");
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.metadata.errorCategory, "circuit_open");
  assert.equal(blocked.metadata.attempts, 0);
  assert.equal(calls, 2);

  now += 1_001;
  const probe = await client.search("query");
  assert.equal(probe.status, "ok");
  assert.equal(probe.metadata.circuit, "half_open");

  const afterRecovery = await client.search("query");
  assert.equal(afterRecovery.status, "ok");
  assert.equal(afterRecovery.metadata.circuit, "closed");
  assert.equal(calls, 4);
});
