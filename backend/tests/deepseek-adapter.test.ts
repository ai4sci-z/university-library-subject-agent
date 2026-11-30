import assert from "node:assert/strict";
import { test } from "node:test";
import { buildChatCompletionRequest } from "../src/lib/llm.ts";

const messages = [{ role: "user" as const, content: "研究问题" }];

test("DeepSeek V4 Flash 快速模式显式关闭思考并保留非思考采样参数", () => {
  assert.deepEqual(buildChatCompletionRequest({
    model: "deepseek-v4-flash",
    messages,
    temperature: 0.3,
    maxTokens: 2048,
    stream: true,
    target: { thinkingMode: "disabled", includeStreamUsage: true, providerUserId: "u_0123456789abcdef" }
  }), {
    model: "deepseek-v4-flash",
    messages,
    temperature: 0.3,
    thinking: { type: "disabled" },
    user_id: "u_0123456789abcdef",
    max_tokens: 2048,
    stream: true,
    stream_options: { include_usage: true }
  });
});

test("DeepSeek V4 Flash 深度模式发送 max effort 且不发送无效 temperature", () => {
  const request = buildChatCompletionRequest({
    model: "deepseek-v4-flash",
    messages,
    temperature: 0.3,
    maxTokens: 8192,
    stream: true,
    target: { thinkingMode: "enabled", reasoningEffort: "max", includeStreamUsage: true, providerUserId: "u_fedcba9876543210" }
  });
  assert.deepEqual(request, {
    model: "deepseek-v4-flash",
    messages,
    thinking: { type: "enabled" },
    reasoning_effort: "max",
    user_id: "u_fedcba9876543210",
    max_tokens: 8192,
    stream: true,
    stream_options: { include_usage: true }
  });
  assert.equal("temperature" in request, false);
});

test("DeepSeek V4 Pro 稳定别名复用显式思考开关与 usage 流尾协议", () => {
  const fast = buildChatCompletionRequest({
    model: "deepseek-v4-pro",
    messages,
    temperature: 0.2,
    maxTokens: 4096,
    stream: true,
    target: { thinkingMode: "disabled", includeStreamUsage: true, providerUserId: "u_pro_fast" }
  });
  assert.equal(fast.model, "deepseek-v4-pro");
  assert.deepEqual(fast.thinking, { type: "disabled" });
  assert.deepEqual(fast.stream_options, { include_usage: true });
  assert.equal(fast.temperature, 0.2);

  const thinking = buildChatCompletionRequest({
    model: "deepseek-v4-pro",
    messages,
    temperature: 0.2,
    maxTokens: 8192,
    stream: true,
    target: { thinkingMode: "enabled", reasoningEffort: "max", includeStreamUsage: true, providerUserId: "u_pro_thinking" }
  });
  assert.deepEqual(thinking.thinking, { type: "enabled" });
  assert.equal(thinking.reasoning_effort, "max");
  assert.equal("temperature" in thinking, false);
  assert.deepEqual(thinking.stream_options, { include_usage: true });
});
