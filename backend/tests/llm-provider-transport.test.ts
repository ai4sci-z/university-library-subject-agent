import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completeLLMTransport,
  LLMTransportProtocolError,
  prepareLLMTransportRequest,
  streamLLMTransport,
  type LLMTransportStreamEvent,
  type LLMTransportTarget
} from "../src/lib/llm-provider-transport.ts";

const placeholderKey = "test-only-placeholder-not-a-provider-key";
const messages = [
  { role: "system" as const, content: "只依据输入作答" },
  { role: "user" as const, content: "给出结论" }
];

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function collectStream(
  dialect: LLMTransportTarget["dialect"],
  sse: string,
  events: LLMTransportStreamEvent[] = []
) {
  for await (const event of streamLLMTransport({
    target: { dialect, baseUrl: "http://local-model.invalid/v1", model: "local-test", apiKey: placeholderKey },
    messages,
    temperature: 0,
    maxTokens: 128,
    fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })
  })) events.push(event);
  return events;
}

test("SSE EOF without a protocol terminal rejects instead of emitting done", async (t) => {
  const cases: Array<{ name: string; dialect: LLMTransportTarget["dialect"]; sse: string }> = [
    { name: "chat partial text", dialect: "openai_chat_completions", sse: sseFrame({ choices: [{ delta: { content: "PRIVATE_PARTIAL_TEXT" }, finish_reason: null }] }) },
    { name: "chat empty stream", dialect: "openai_chat_completions", sse: ": keep-alive\n\n" },
    { name: "responses partial text", dialect: "openai_responses", sse: sseFrame({ type: "response.output_text.delta", delta: "PRIVATE_PARTIAL_TEXT" }) },
    { name: "anthropic stop reason without message_stop", dialect: "anthropic_messages", sse: sseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "PRIVATE_PARTIAL_TEXT" } }) + sseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" } }) }
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const events: LLMTransportStreamEvent[] = [];
    await assert.rejects(collectStream(item.dialect, item.sse, events), (error: unknown) => {
      assert.ok(error instanceof LLMTransportProtocolError);
      assert.equal(error.code, "stream_error");
      assert.equal(error.message, "LLM transport protocol error: stream_error");
      return true;
    });
    assert.equal(events.some((event) => event.type === "done"), false);
  });
});

test("local Chat EOF with finish_reason keeps one done event and trailing usage", async (t) => {
  for (const reason of ["stop", "length", "content_filter"]) await t.test(reason, async () => {
    const events = await collectStream("openai_chat_completions",
      sseFrame({ choices: [{ delta: { content: "answer" }, finish_reason: null }] })
      + sseFrame({ choices: [{ delta: {}, finish_reason: reason }] })
      + sseFrame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }).trimEnd());
    assert.deepEqual(events.filter((event) => event.type === "done"), [{
      type: "done", model: "local-test", finishReason: reason,
      usage: { inputTokens: 5, outputTokens: 2, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    }]);
  });
});

test("Chat DONE without finish_reason remains a valid protocol terminal", async () => {
  const events = await collectStream("openai_chat_completions",
    sseFrame({ choices: [{ delta: { content: "answer" } }] }) + "data: [DONE]\n\n");
  assert.deepEqual(events.filter((event) => event.type === "done"), [
    { type: "done", model: "local-test", finishReason: null, usage: null }
  ]);
});

test("Chat upstream error frames reject with a fixed category before DONE", async (t) => {
  for (const errorFrame of [
    sseFrame({ error: { message: "PRIVATE_UPSTREAM_BODY", type: "server_error" } }),
    "event: error\n" + sseFrame({ message: "PRIVATE_UPSTREAM_BODY" })
  ]) await t.test(errorFrame.startsWith("event:") ? "named error event" : "error payload", async () => {
    const events: LLMTransportStreamEvent[] = [];
    await assert.rejects(collectStream("openai_chat_completions",
      sseFrame({ choices: [{ delta: { content: "partial" } }] }) + errorFrame + "data: [DONE]\n\n", events),
    (error: unknown) => {
      assert.ok(error instanceof LLMTransportProtocolError);
      assert.equal(error.code, "stream_error");
      assert.equal(error.message, "LLM transport protocol error: stream_error");
      return true;
    });
    assert.equal(events.some((event) => event.type === "done"), false);
  });
});

test("Responses incomplete preserves an unsuccessful reason even without status", async () => {
  const events = await collectStream("openai_responses",
    sseFrame({ type: "response.output_text.delta", delta: "partial" })
    + sseFrame({ type: "response.incomplete", response: {} }));
  assert.deepEqual(events.filter((event) => event.type === "done"), [
    { type: "done", model: "local-test", finishReason: "incomplete", usage: null }
  ]);
});

test("三个 transport 构造各自真实协议，不用 Chat Completions 假冒官方 Claude", () => {
  const chat = prepareLLMTransportRequest({
    target: {
      dialect: "openai_chat_completions",
      baseUrl: "https://gateway.example.invalid/v1/",
      model: "compatible-model",
      apiKey: placeholderKey,
      includeStreamUsage: true
    },
    messages,
    temperature: 0.2,
    maxTokens: 512,
    stream: true,
    responseFormat: { type: "json_object" }
  });
  assert.equal(chat.url, "https://gateway.example.invalid/v1/chat/completions");
  assert.equal(chat.headers.authorization, `Bearer ${placeholderKey}`);
  assert.deepEqual(chat.body, {
    model: "compatible-model",
    messages,
    temperature: 0.2,
    max_tokens: 512,
    stream: true,
    stream_options: { include_usage: true },
    response_format: { type: "json_object" }
  });

  const responses = prepareLLMTransportRequest({
    target: {
      dialect: "openai_responses",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-test-snapshot",
      apiKey: placeholderKey
    },
    messages,
    temperature: 0.2,
    maxTokens: 512,
    stream: false,
    responseFormat: { type: "json_object" }
  });
  assert.equal(responses.url, "https://api.openai.com/v1/responses");
  assert.equal(responses.headers.authorization, `Bearer ${placeholderKey}`);
  assert.deepEqual(responses.body, {
    model: "gpt-test-snapshot",
    instructions: "只依据输入作答",
    input: [{ role: "user", content: "给出结论" }],
    temperature: 0.2,
    max_output_tokens: 512,
    stream: false,
    text: { format: { type: "json_object" } }
  });

  const anthropic = prepareLLMTransportRequest({
    target: {
      dialect: "anthropic_messages",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-test-snapshot",
      apiKey: placeholderKey
    },
    messages,
    temperature: 0.2,
    maxTokens: 512,
    stream: true,
    responseFormat: { type: "json_object" }
  });
  assert.equal(anthropic.url, "https://api.anthropic.com/v1/messages");
  assert.equal(anthropic.headers["x-api-key"], placeholderKey);
  assert.equal(anthropic.headers["anthropic-version"], "2023-06-01");
  assert.equal("authorization" in anthropic.headers, false);
  assert.deepEqual(anthropic.body, {
    model: "claude-test-snapshot",
    system: [{ type: "text", text: "只依据输入作答" }],
    messages: [{ role: "user", content: "给出结论" }],
    temperature: 0.2,
    max_tokens: 512,
    stream: true
  });
});

test("三种非流响应统一正文、停止原因、工具调用和 usage", async () => {
  const fixtures: Array<{ target: LLMTransportTarget; payload: unknown }> = [
    {
      target: { dialect: "openai_chat_completions", baseUrl: "https://chat.invalid/v1", model: "chat", apiKey: placeholderKey },
      payload: {
        model: "chat-returned",
        choices: [{ finish_reason: "stop", message: { content: "chat answer", tool_calls: [{ id: "c1", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } }
      }
    },
    {
      target: { dialect: "openai_responses", baseUrl: "https://api.openai.com/v1", model: "responses", apiKey: placeholderKey },
      payload: {
        model: "responses-returned",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "responses answer" }] },
          { type: "function_call", call_id: "c2", name: "lookup", arguments: "{\"q\":\"y\"}" }
        ],
        usage: { input_tokens: 11, output_tokens: 5, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } }
      }
    },
    {
      target: { dialect: "anthropic_messages", baseUrl: "https://api.anthropic.com/v1", model: "claude", apiKey: placeholderKey },
      payload: {
        model: "claude-returned",
        stop_reason: "max_tokens",
        content: [
          { type: "text", text: "claude answer" },
          { type: "tool_use", id: "c3", name: "lookup", input: { q: "z" } }
        ],
        usage: { input_tokens: 12, output_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 1 }
      }
    }
  ];

  const expected = [
    { content: "chat answer", finishReason: "stop", model: "chat-returned", inputTokens: 10, outputTokens: 4, reasoningTokens: 0, cacheReadTokens: 2, cacheWriteTokens: 0, toolArgument: "x" },
    { content: "responses answer", finishReason: "stop", model: "responses-returned", inputTokens: 11, outputTokens: 5, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, toolArgument: "y" },
    { content: "claude answer", finishReason: "length", model: "claude-returned", inputTokens: 12, outputTokens: 6, reasoningTokens: 0, cacheReadTokens: 4, cacheWriteTokens: 1, toolArgument: "z" }
  ];

  for (const [index, fixture] of fixtures.entries()) {
    const result = await completeLLMTransport({
      target: fixture.target,
      messages,
      temperature: 0.2,
      maxTokens: 512,
      fetch: async () => Response.json(fixture.payload)
    });
    assert.deepEqual({
      content: result.content,
      finishReason: result.finishReason,
      model: result.model,
      ...result.usage,
      toolArgument: result.toolCalls[0]?.arguments.q
    }, expected[index]);
  }
});

test("Responses 与 Anthropic SSE 都归一成同一流事件", async () => {
  const responseSse = [
    "event: response.output_text.delta",
    'data: {"type":"response.output_text.delta","delta":"OpenAI"}',
    "",
    "event: response.completed",
    'data: {"type":"response.completed","response":{"model":"gpt-test","status":"completed","usage":{"input_tokens":7,"output_tokens":2,"output_tokens_details":{"reasoning_tokens":1}}}}',
    ""
  ].join("\n");
  const anthropicSse = [
    "event: message_start",
    'data: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":8,"output_tokens":0}}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude"}}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
    ""
  ].join("\n");

  const collect = async (target: LLMTransportTarget, sse: string) => {
    const events = [];
    for await (const event of streamLLMTransport({
      target,
      messages,
      temperature: 0.2,
      maxTokens: 512,
      fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })
    })) events.push(event);
    return events;
  };

  assert.deepEqual(await collect(
    { dialect: "openai_responses", baseUrl: "https://api.openai.com/v1", model: "gpt-test", apiKey: placeholderKey },
    responseSse
  ), [
    { type: "metadata", providerRequestId: null },
    { type: "text_delta", text: "OpenAI" },
    { type: "done", model: "gpt-test", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 2, reasoningTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }
  ]);
  assert.deepEqual(await collect(
    { dialect: "anthropic_messages", baseUrl: "https://api.anthropic.com/v1", model: "claude-test", apiKey: placeholderKey },
    anthropicSse
  ), [
    { type: "metadata", providerRequestId: null },
    { type: "text_delta", text: "Claude" },
    { type: "done", model: "claude-test", finishReason: "stop", usage: { inputTokens: 8, outputTokens: 3, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }
  ]);
});

test("真实 chat 主链消费 Responses 与 Anthropic 的统一流，不再读取厂商帧结构", async () => {
  const { createChatCompletionFetchTestAdapter } = await import("../src/lib/llm.ts");
  const fixtures: Array<{ target: LLMTransportTarget; sse: string; answer: string; finishReason: string }> = [
    {
      target: { dialect: "openai_responses", baseUrl: "https://api.openai.com/v1", model: "gpt-test", apiKey: placeholderKey },
      sse: [
        "event: response.output_text.delta",
        'data: {"type":"response.output_text.delta","delta":"Responses 主链"}',
        "",
        "event: response.completed",
        'data: {"type":"response.completed","response":{"model":"gpt-test","status":"completed","usage":{"input_tokens":9,"output_tokens":4}}}',
        ""
      ].join("\n"),
      answer: "Responses 主链",
      finishReason: "stop"
    },
    {
      target: { dialect: "anthropic_messages", baseUrl: "https://api.anthropic.com/v1", model: "claude-test", apiKey: placeholderKey },
      sse: [
        "event: message_start",
        'data: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":10,"output_tokens":0}}}',
        "",
        "event: content_block_delta",
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic 主链"}}',
        "",
        "event: message_delta",
        'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":5}}',
        "",
        "event: message_stop",
        'data: {"type":"message_stop"}',
        ""
      ].join("\n"),
      answer: "Anthropic 主链",
      finishReason: "length"
    }
  ];

  for (const fixture of fixtures) {
    let capturedUrl = "";
    const adapter = createChatCompletionFetchTestAdapter(async (input) => {
      capturedUrl = String(input);
      return new Response(fixture.sse, { headers: { "content-type": "text/event-stream" } });
    });
    const status = {
      finishReason: null,
      usedReasoning: false,
      providerRequestId: null,
      usage: null
    };
    let answer = "";
    for await (const piece of adapter(messages, 512, {
      baseUrl: fixture.target.baseUrl,
      model: fixture.target.model,
      apiKey: fixture.target.apiKey,
      transport: fixture.target.dialect,
      maxAttempts: 1
    }, status)) answer += piece;
    assert.equal(answer, fixture.answer);
    assert.equal(status.finishReason, fixture.finishReason);
    assert.match(capturedUrl, fixture.target.dialect === "openai_responses" ? /\/responses$/ : /\/messages$/);
  }
});
