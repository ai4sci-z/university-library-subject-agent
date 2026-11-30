import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { findModel } from "../src/lib/model-registry.js";
import { probeConfiguredModel } from "../src/lib/configured-model-probe.js";
import { LLMTransportHttpError, LLMTransportProtocolError } from "../src/lib/llm-provider-transport.js";

const MODEL_ID = "customer-openai";
const MODEL_NAME = "local-contract-model";
const API_KEY = "test-only-placeholder-not-a-provider-key";
const ENVIRONMENT = {
  CUSTOM_LLM_MODEL: MODEL_NAME,
  CUSTOM_LLM_API_KEY: API_KEY,
  CUSTOM_LLM_TRANSPORT: "openai_chat_completions",
  CUSTOM_LLM_REASONING: "false",
  CUSTOM_LLM_INCLUDE_STREAM_USAGE: "false"
};

/** A loopback protocol fixture, not a running inference model or hardware benchmark. */
export async function runLocalModelContractTest() {
  let scenario: "complete" | "partial" | "empty" | "unauthorized" = "complete";
  let verifiedRequests = 0;
  const server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 16_384) { response.writeHead(413).end(); return; }
        parts.push(bytes);
      }
      const parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (request.method !== "POST" || request.url !== "/v1/chat/completions"
        || request.headers.authorization !== `Bearer ${API_KEY}`
        || parsed?.model !== MODEL_NAME || parsed?.stream !== true
        || parsed?.max_tokens !== 128 || "stream_options" in parsed) {
        response.writeHead(400).end();
        return;
      }
      verifiedRequests += 1;
      if (scenario === "unauthorized") {
        response.writeHead(401).end("local fixture unauthorized");
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
      if (scenario !== "empty") {
        response.write(`data: ${JSON.stringify({ model: MODEL_NAME, choices: [{ delta: { content: "OK" } }] })}\n\n`);
      }
      if (scenario !== "partial") response.write("data: [DONE]\n\n");
      response.end();
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
  server.requestTimeout = 5_000;
  const previous = new Map(["CUSTOM_LLM_BASE_URL", ...Object.keys(ENVIRONMENT)]
    .map((name) => [name, process.env[name]] as const));
  const startedAt = Date.now();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    Object.assign(process.env, ENVIRONMENT, { CUSTOM_LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1` });
    const option = findModel(MODEL_ID);
    assert.ok(option);
    assert.equal(option.autoFallback, false);
    const probe = () => probeConfiguredModel(option, API_KEY, globalThis.fetch, 5_000);

    assert.deepEqual(await probe(), { id: MODEL_ID, ok: true });
    scenario = "partial";
    await assert.rejects(probe, (error: unknown) => error instanceof LLMTransportProtocolError);
    scenario = "empty";
    await assert.rejects(probe, (error: unknown) => error instanceof LLMTransportProtocolError);
    scenario = "unauthorized";
    await assert.rejects(probe, (error: unknown) => error instanceof LLMTransportHttpError && error.status === 401);
    assert.equal(verifiedRequests, 4);
    return {
      ok: true,
      modelId: MODEL_ID,
      transport: option.transport,
      simulatedModel: true,
      hardwareValidated: false,
      checks: ["complete_stream", "reject_partial_stream", "reject_empty_output", "reject_unauthorized"],
      verifiedRequests,
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runLocalModelContractTest().then((result) => process.stdout.write(`${JSON.stringify(result)}\n`)).catch(() => {
    process.stderr.write(`${JSON.stringify({ ok: false, category: "local_model_contract_failed" })}\n`);
    process.exitCode = 1;
  });
}
