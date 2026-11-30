import assert from "node:assert/strict";
import { test } from "node:test";
import { decideChatStreamFailure } from "../src/lib/chat-stream-recovery.js";

test("中途断流、超时、429 与 5xx 都保留 running 请求且不把半截回答标成完成", () => {
  for (const category of ["network", "timeout", "rate_limit", "server_error"] as const) {
    const decision = decideChatStreamFailure({
      category,
      retryable: true,
      userMessage: "可安全展示的恢复提示",
      logReason: `safe:${category}`
    }, 12);
    assert.deepEqual(decision, {
      recoverable: true,
      persistAssistant: false,
      sendDone: false,
      deliveryStatus: "recoverable",
      message: "可安全展示的恢复提示",
      category
    });
  }
});

test("参数、鉴权与额度终态明确结束但不伪造一条助手回答", () => {
  for (const category of ["bad_request", "auth", "quota", "content_filter"] as const) {
    const decision = decideChatStreamFailure({
      category,
      retryable: false,
      userMessage: "不可重试的安全提示",
      logReason: `safe:${category}`
    }, 0);
    assert.deepEqual(decision, {
      recoverable: false,
      persistAssistant: false,
      sendDone: true,
      deliveryStatus: "failed",
      message: "不可重试的安全提示",
      category
    });
  }
});
