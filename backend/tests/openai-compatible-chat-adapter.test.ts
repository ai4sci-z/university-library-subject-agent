import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildChatCompletionRequest,
  openAICompatibleHeaders,
  providerRequestIdFromHeaders,
  streamUsageFromPayload
} from "../src/lib/llm.ts";
import { parseOpenAISseLine } from "../src/lib/openai-sse.ts";

const messages = [{ role: "user" as const, content: "请综合分析这个研究问题" }];

test("OpenAI-compatible 通道只在服务端显式开启时附加流尾 usage 参数", () => {
  const request = buildChatCompletionRequest({
    model: "claude-opus-5",
    messages,
    temperature: 0.3,
    maxTokens: 8192,
    stream: true,
    target: { includeStreamUsage: true }
  });
  assert.deepEqual(request, {
    model: "claude-opus-5",
    messages,
    temperature: 0.3,
    max_tokens: 8192,
    stream: true,
    stream_options: { include_usage: true }
  });
  assert.equal("reasoning_effort" in request, false);
  assert.equal("thinking" in request, false);

  const compatibleMinimum = buildChatCompletionRequest({
    model: "claude-opus-5",
    messages,
    temperature: 0.3,
    maxTokens: 8192,
    stream: true
  });
  assert.equal("stream_options" in compatibleMinimum, false,
    "基础 Chat Completions 兼容通道不应被强制要求流尾 usage");

  const modelNameCannotOverrideCapability = buildChatCompletionRequest({
    model: "deepseek-v4-relay-alias",
    messages,
    temperature: 0.3,
    maxTokens: 8192,
    stream: true,
    target: { includeStreamUsage: false }
  });
  assert.equal("stream_options" in modelNameCannotOverrideCapability, false,
    "兼容通道的模型名不能绕过服务端显式能力开关");
});

test("兼容端点排障 ID 只接受安全的 x-request-id 响应头", () => {
  assert.equal(providerRequestIdFromHeaders(new Headers({ "x-request-id": "req_compat-safe:01" })),
    "req_compat-safe:01");
  assert.equal(providerRequestIdFromHeaders(new Headers({ "x-request-id": "bad request id" })), null);
  assert.equal(providerRequestIdFromHeaders(new Headers()), null);
});

test("兼容端点统一发送明确 User-Agent 且不改变 Bearer 凭据", () => {
  const fixtureKey = ["test", "only", "placeholder"].join("-");
  assert.deepEqual(openAICompatibleHeaders(fixtureKey), {
    "content-type": "application/json",
    authorization: ["Bearer", fixtureKey].join(" "),
    "user-agent": "university-library-subject-agent/1.0"
  });
});

test("兼容端点 usage-only 流尾帧归一化输入、输出、推理与缓存命中 token", () => {
  const frame = parseOpenAISseLine(
    'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":80},"completion_tokens_details":{"reasoning_tokens":30}}}'
  );
  assert.equal(frame.kind, "data");
  if (frame.kind !== "data") return;
  assert.deepEqual(streamUsageFromPayload(frame.payload), {
    inputTokens: 120,
    outputTokens: 45,
    reasoningTokens: 30,
    cacheReadTokens: 80,
    cacheWriteTokens: 0
  });
});
