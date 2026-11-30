import assert from "node:assert/strict";
import test from "node:test";
import { parseOpenAISseLine, validateOpenAISseCompletion } from "../src/lib/openai-sse.js";

test("DeepSeek keep-alive、空行和 SSE 元数据都只算连接活动", () => {
  for (const line of ["", "   ", ": keep-alive", ":keep-alive", "event: message", "id: 42", "retry: 1000"]) {
    assert.deepEqual(parseOpenAISseLine(line), { kind: "ignore" });
  }
});

test("正文、隐藏思考、结束原因和 usage-only 尾帧均可独立解析", () => {
  const content = parseOpenAISseLine('data: {"id":"req-safe","choices":[{"delta":{"content":"结论"}}]}');
  assert.equal(content.kind, "data");
  if (content.kind === "data") assert.equal(content.payload.choices?.[0]?.delta?.content, "结论");

  const reasoning = parseOpenAISseLine('data: {"choices":[{"delta":{"reasoning_content":"hidden"},"finish_reason":null}]}');
  assert.equal(reasoning.kind, "data");
  if (reasoning.kind === "data") assert.equal(reasoning.payload.choices?.[0]?.delta?.reasoning_content, "hidden");

  const usage = parseOpenAISseLine('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20}}');
  assert.equal(usage.kind, "data");
  if (usage.kind === "data") assert.equal(usage.payload.usage?.prompt_cache_hit_tokens, 80);
  assert.deepEqual(parseOpenAISseLine("data: [DONE]"), { kind: "done" });
});

test("坏 data 帧被分类但不回显上游正文", () => {
  assert.deepEqual(parseOpenAISseLine("data: {not-json}"), { kind: "malformed" });
  assert.deepEqual(parseOpenAISseLine("data: []"), { kind: "malformed" });
});

test("空流或只有思考不能冒充成功，失败原因只保留安全计数", () => {
  assert.deepEqual(validateOpenAISseCompletion(true, 99), { ok: true });
  assert.deepEqual(validateOpenAISseCompletion(false, 2), { ok: false, safeReason: "empty_stream|malformed_frames=2" });
  assert.deepEqual(validateOpenAISseCompletion(false, Number.NaN), { ok: false, safeReason: "empty_stream|malformed_frames=0" });
});
