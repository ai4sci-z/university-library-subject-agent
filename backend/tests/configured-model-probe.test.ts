import assert from "node:assert/strict";
import { after, test } from "node:test";
import { probeConfiguredModel, probeConfiguredModelWithRetry } from "../src/lib/configured-model-probe.ts";
import type { ModelOption } from "../src/lib/model-registry.ts";
import { LLMTransportProtocolError } from "../src/lib/llm-provider-transport.ts";

const option: ModelOption = {
  id: "customer-openai",
  family: "测试模型",
  label: "测试模型",
  hint: "仅用于测试",
  provider: "甲方 OpenAI 兼容接口",
  baseUrl: "https://relay.example.invalid/v1",
  model: "deepseek-v4-relay-alias",
  apiKeyEnv: "CUSTOM_LLM_API_KEY",
  transport: "openai_chat_completions",
  reasoning: false,
  includeStreamUsage: false,
  autoFallback: false,
  priority: -1
};

const previous = {
  baseUrl: process.env.CUSTOM_LLM_BASE_URL,
  model: process.env.CUSTOM_LLM_MODEL,
  apiKey: process.env.CUSTOM_LLM_API_KEY,
  transport: process.env.CUSTOM_LLM_TRANSPORT
};
process.env.CUSTOM_LLM_BASE_URL = option.baseUrl;
process.env.CUSTOM_LLM_MODEL = option.model;
process.env.CUSTOM_LLM_API_KEY = "test-only-placeholder";
process.env.CUSTOM_LLM_TRANSPORT = option.transport;
after(() => {
  for (const [name, value] of [
    ["CUSTOM_LLM_BASE_URL", previous.baseUrl],
    ["CUSTOM_LLM_MODEL", previous.model],
    ["CUSTOM_LLM_API_KEY", previous.apiKey],
    ["CUSTOM_LLM_TRANSPORT", previous.transport]
  ] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

test("手选模型发布探针走真实流式适配器且模型名不能绕过 usage 开关", async () => {
  let body: Record<string, unknown> = {};
  const result = await probeConfiguredModel(option, "test-only-placeholder", async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response([
      'data: {"model":"relay","choices":[{"delta":{"content":"OK"}}]}',
      "",
      "data: [DONE]",
      ""
    ].join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  assert.deepEqual(result, { id: "customer-openai", ok: true });
  assert.equal("stream_options" in body, false);
  assert.equal(body.max_tokens, 128, "生产探针必须给兼容中转保留足够的最小正文预算");
});

test("手选模型流式探针没有正文时失败，不能用 HTTP 200 冒充可用", async () => {
  await assert.rejects(
    probeConfiguredModel(option, "test-only-placeholder", async () => new Response(
      "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )),
    /LLM transport protocol error: invalid_response/
  );
});

test("手选模型探针对 5xx 做有限指数退避后恢复", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await probeConfiguredModelWithRetry(option, "test-only-placeholder", {
    providerFetch: async () => {
      calls += 1;
      if (calls < 3) return new Response("upstream unavailable", { status: 502 });
      return new Response([
        'data: {"choices":[{"delta":{"content":"OK"}}]}',
        "",
        "data: [DONE]",
        ""
      ].join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    sleep: async (delayMs) => { delays.push(delayMs); }
  });
  assert.deepEqual(result, { id: "customer-openai", ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
});

test("手选模型探针对鉴权和协议错误立即失败", async () => {
  for (const response of [
    () => new Response("unauthorized", { status: 401 }),
    () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  ]) {
    let calls = 0;
    await assert.rejects(probeConfiguredModelWithRetry(option, "test-only-placeholder", {
      providerFetch: async () => { calls += 1; return response(); },
      sleep: async () => { throw new Error("硬错误不得进入重试等待"); }
    }));
    assert.equal(calls, 1);
  }
});

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

test("configured probe rejects incomplete text streams without retry or leaked body", async (t) => {
  const text = sseFrame({ choices: [{ delta: { content: "PRIVATE_PROBE_TEXT" } }] });
  const cases: Array<{ name: string; dialect: ModelOption["transport"]; sse: string; code: string }> = [
    { name: "chat EOF without terminal", dialect: "openai_chat_completions", sse: text, code: "stream_error" },
    ...["length", "content_filter", "incomplete"].map((reason) => ({
      name: `chat ${reason}`, dialect: "openai_chat_completions" as const,
      sse: text + sseFrame({ choices: [{ delta: {}, finish_reason: reason }] }) + "data: [DONE]\n\n",
      code: "invalid_response"
    })),
    { name: "chat length at EOF", dialect: "openai_chat_completions", sse: text + sseFrame({ choices: [{ delta: {}, finish_reason: "length" }] }), code: "invalid_response" },
    { name: "responses incomplete event", dialect: "openai_responses", sse: sseFrame({ type: "response.output_text.delta", delta: "PRIVATE_PROBE_TEXT" }) + sseFrame({ type: "response.incomplete", response: {} }), code: "invalid_response" },
    { name: "responses token limit", dialect: "openai_responses", sse: sseFrame({ type: "response.output_text.delta", delta: "PRIVATE_PROBE_TEXT" }) + sseFrame({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }), code: "invalid_response" },
    { name: "responses EOF without terminal", dialect: "openai_responses", sse: sseFrame({ type: "response.output_text.delta", delta: "PRIVATE_PROBE_TEXT" }), code: "stream_error" },
    { name: "anthropic token limit", dialect: "anthropic_messages", sse: sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "PRIVATE_PROBE_TEXT" } }) + sseFrame({ type: "message_delta", delta: { stop_reason: "max_tokens" } }) + sseFrame({ type: "message_stop" }), code: "invalid_response" },
    { name: "anthropic EOF without terminal", dialect: "anthropic_messages", sse: sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "PRIVATE_PROBE_TEXT" } }) + sseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" } }), code: "stream_error" }
  ];
  const previousTransport = process.env.CUSTOM_LLM_TRANSPORT;
  try {
    for (const item of cases) await t.test(item.name, async () => {
      process.env.CUSTOM_LLM_TRANSPORT = item.dialect;
      let calls = 0;
      await assert.rejects(probeConfiguredModelWithRetry({ ...option, transport: item.dialect }, "test-only-placeholder", {
        providerFetch: async () => {
          calls += 1;
          return new Response(item.sse, { headers: { "content-type": "text/event-stream" } });
        },
        sleep: async () => assert.fail("Protocol failures must not retry")
      }), (error: unknown) => {
        assert.ok(error instanceof LLMTransportProtocolError);
        assert.equal(error.code, item.code);
        assert.equal(error.message, `LLM transport protocol error: ${item.code}`);
        return true;
      });
      assert.equal(calls, 1);
    });
  } finally {
    if (previousTransport === undefined) delete process.env.CUSTOM_LLM_TRANSPORT;
    else process.env.CUSTOM_LLM_TRANSPORT = previousTransport;
  }
});

test("configured probe accepts local Chat finish_reason stop at EOF", async () => {
  const result = await probeConfiguredModel(option, "test-only-placeholder", async () => new Response(
    sseFrame({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }).trimEnd(),
    { headers: { "content-type": "text/event-stream" } }
  ));
  assert.deepEqual(result, { id: "customer-openai", ok: true });
});
