import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { test } from "node:test";
import { embedResearchTexts, resolveResearchEmbeddingConfig, ResearchEmbeddingError, type ResearchEmbeddingConfig } from "../src/lib/research-embedding.ts";

async function withServer(handler: RequestListener, run: (config: ResearchEmbeddingConfig) => Promise<void>) {
  const server = createServer(handler);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await run({
      provider: "openai-compatible", baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "test-only-placeholder", model: "local-protocol-fixture", modelVersion: "v1",
      batchSize: 2, timeoutMs: 500, maxAttempts: 2
    });
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("dedicated embedding HTTP uses only campus credentials and never falls back after rejection", { timeout: 10_000 }, async () => {
  let requests = 0;
  let unauthorized = false;
  await withServer((request, response) => {
    request.resume();
    requests += 1;
    assert.equal(request.url, "/v1/embeddings");
    assert.equal(request.headers.authorization, ["Bearer", "fake-key-campus"].join(" "));
    response.writeHead(unauthorized ? 401 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(unauthorized ? { error: "private-error" } : { data: [{ index: 0, embedding: [1, 0.5] }] }));
  }, async (local) => {
    const config = resolveResearchEmbeddingConfig({
      RESEARCH_EMBED_BASE_URL: local.baseUrl, RESEARCH_EMBED_API_KEY: "fake-key-campus",
      RESEARCH_EMBED_MODEL: local.model, RESEARCH_EMBED_MODEL_VERSION: local.modelVersion,
      SILICONFLOW_API_KEY: "fake-key-merchant", SILICONFLOW_BASE_URL: "https://merchant.example.invalid/v1"
    });
    assert.ok(config);
    const destinations: string[] = [];
    const guardedFetch: typeof fetch = async (input, init) => {
      assert.equal(String(input), `${local.baseUrl}/embeddings`);
      destinations.push(String(input));
      return fetch(input, init);
    };
    const options = { config, dependencies: { fetch: guardedFetch } };
    assert.deepEqual((await embedResearchTexts(["local protocol fixture"], options)).vectors, [[1, 0.5]]);
    unauthorized = true;
    await assert.rejects(embedResearchTexts(["local protocol fixture"], options),
      (error: unknown) => error instanceof ResearchEmbeddingError && error.category === "auth" && !error.retryable);
    assert.equal(destinations.length, 2);
  });
  assert.equal(requests, 2);
});

test("local embedding retries a stalled response body and recovers without changing batch order", { timeout: 10_000 }, async () => {
  let requests = 0;
  let controlChecks = 0;
  const delays: number[] = [];
  await withServer((request, response) => {
    request.resume();
    requests += 1;
    assert.equal(request.url, "/v1/embeddings");
    response.writeHead(200, { "content-type": "application/json" });
    if (requests === 1) {
      response.write('{"data":[');
      return;
    }
    response.end(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }));
  }, async (config) => {
    const result = await embedResearchTexts(["fixture-a", "fixture-b"], {
      config, beforeAttempt: async () => { controlChecks += 1; },
      dependencies: { sleep: async (ms) => { delays.push(ms); }, random: () => 0.5 }
    });
    assert.equal(result.attempts, 2);
    assert.deepEqual(result.vectors, [[1, 0], [0, 1]]);
  });
  assert.equal(requests, 2);
  assert.equal(controlChecks, 2);
  assert.deepEqual(delays, [125]);
});

test("local embedding exhausts bounded body timeouts as timeout, with no provider details", { timeout: 10_000 }, async () => {
  let requests = 0;
  await withServer((request, response) => {
    request.resume();
    requests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"private-provider-body":"');
  }, async (config) => {
    await assert.rejects(embedResearchTexts(["private-input-fixture"], {
      config, dependencies: { sleep: async () => {} }
    }), (error: unknown) => {
      assert.ok(error instanceof ResearchEmbeddingError);
      assert.equal(error.category, "timeout");
      assert.equal(error.retryable, true);
      assert.doesNotMatch(String(error), /private-provider-body|private-input-fixture|test-only-placeholder/);
      return true;
    });
  });
  assert.equal(requests, 2);
});

test("local embedding does not retry a complete malformed JSON response", { timeout: 10_000 }, async () => {
  let requests = 0;
  await withServer((request, response) => {
    request.resume();
    requests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"data":[');
  }, async (config) => {
    await assert.rejects(embedResearchTexts(["fixture"], { config }),
      (error: unknown) => error instanceof ResearchEmbeddingError && error.category === "bad_response" && !error.retryable);
  });
  assert.equal(requests, 1);
});

test("local embedding retries a disconnected response body within the same attempt budget", { timeout: 10_000 }, async () => {
  let requests = 0;
  await withServer((request, response) => {
    request.resume();
    requests += 1;
    response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    response.write('{"data":[', () => response.destroy());
  }, async (config) => {
    await assert.rejects(embedResearchTexts(["fixture"], {
      config, dependencies: { sleep: async () => {} }
    }), (error: unknown) => error instanceof ResearchEmbeddingError && error.category === "network" && error.retryable);
  });
  assert.equal(requests, 2);
});
