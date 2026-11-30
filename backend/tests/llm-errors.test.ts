// 模型调用错误分类与退避策略的单元测试（被测代码：src/lib/llm-errors.ts）。
// 核心承诺：可恢复的错误（限流、5xx、超时、网络）才重试；
// 花钱也没用的错误（余额不足、参数错误、内容拦截）绝不重试。
// 运行方式：npm test。

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyHttpStatus, classifyThrown, backoffDelay } from "../src/lib/llm-errors.ts";

test("402 判为额度不足（quota），不可重试", () => {
  // 真实教训：硅基流动账户余额为 0 时全部模型返回 402，
  // 若误判为服务故障去重试，只会让用户白等
  const result = classifyHttpStatus(402, "Insufficient balance");
  assert.equal(result.category, "quota");
  assert.equal(result.retryable, false);
  assert.match(result.userMessage, /额度/, "提示语应引导用户换模型，而不是让他重试");
});

test("429 判为限流（rate_limit），可重试，并解析 retry-after", () => {
  const result = classifyHttpStatus(429, "Too Many Requests", "2");
  assert.equal(result.category, "rate_limit");
  assert.equal(result.retryable, true);
  assert.equal(result.retryAfterMs, 2000, "retry-after 头的秒数应换算为毫秒");
});

test("5xx 判为上游故障（server_error），可重试", () => {
  const result = classifyHttpStatus(503, "upstream overloaded");
  assert.equal(result.category, "server_error");
  assert.equal(result.retryable, true);
});

test("400 上下文超长判为参数错误（bad_request），不可重试", () => {
  const result = classifyHttpStatus(400, "context length exceeded");
  assert.equal(result.category, "bad_request");
  assert.equal(result.retryable, false, "重试多少次结果都一样，不该白花钱");
});

test("错误详情含安全拦截关键词时判为 content_filter，不可重试", () => {
  const result = classifyHttpStatus(400, "request blocked by safety policy");
  assert.equal(result.category, "content_filter");
  assert.equal(result.retryable, false);
});

test("AbortError 判为超时（timeout），可重试", () => {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  const result = classifyThrown(error);
  assert.equal(result.category, "timeout");
  assert.equal(result.retryable, true);
});

test("fetch failed 判为网络错误（network），可重试", () => {
  const sentinel = "RAW_PROVIDER_SENTINEL_must_not_persist";
  const result = classifyThrown(new Error(`fetch failed ${sentinel}`));
  assert.equal(result.category, "network");
  assert.equal(result.retryable, true);
  assert.equal(result.logReason, "network");
  assert.doesNotMatch(result.logReason, new RegExp(sentinel), "运行台账原因不得保存任意上游错误正文");
});

test("HTTP 错误分类后不把供应商响应正文写入运行台账", () => {
  const sentinel = "RAW_HTTP_BODY_SENTINEL_must_not_persist";
  const result = classifyHttpStatus(503, `upstream overloaded ${sentinel}`);
  assert.equal(result.category, "server_error");
  assert.equal(result.logReason, "HTTP 503｜server_error");
  assert.doesNotMatch(result.logReason, new RegExp(sentinel));
});

test("backoffDelay 有上限且非负（指数退避 + 全抖动）", () => {
  // 抖动是随机的，采样多次验证边界：
  // attempt 很大时也不能超过 8 秒上限，避免用户无限等待
  for (let i = 0; i < 200; i++) {
    const delay = backoffDelay(10);
    assert.ok(delay >= 0, "延迟不能为负");
    assert.ok(delay <= 8000, `延迟 ${delay}ms 超过了 8000ms 上限`);
  }
  // 第 0 次重试的上限是 baseMs（500ms）
  for (let i = 0; i < 200; i++) {
    assert.ok(backoffDelay(0) <= 500);
  }
});
