import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { deliverAuthToken } from "../src/lib/auth-token-delivery.ts";
import {
  clearCapturedVerificationDeliveriesForTest,
  readCapturedVerificationDeliveriesForTest
} from "../src/lib/verification-delivery.ts";

test("生产交付缺少显式 HTTPS 前端地址时拒绝发送且不返回预览链接", async () => {
  const previous = { nodeEnv: process.env.NODE_ENV, base: process.env.AUTH_PUBLIC_BASE_URL, frontend: process.env.FRONTEND_URL, webhook: process.env.AUTH_EMAIL_WEBHOOK_URL, mode: process.env.AUTH_TOKEN_DELIVERY_MODE };
  process.env.NODE_ENV = "production";
  delete process.env.AUTH_PUBLIC_BASE_URL;
  delete process.env.FRONTEND_URL;
  process.env.AUTH_EMAIL_WEBHOOK_URL = "https://mailer.test/deliver";
  process.env.AUTH_TOKEN_DELIVERY_MODE = "preview";
  try {
    const result = await deliverAuthToken({ email: "user@test.invalid", token: "secret-token-must-not-leak", purpose: "verify_email", expiresAt: new Date(Date.now() + 60_000) });
    assert.deepEqual(result, { delivered: false });
    assert.equal(JSON.stringify(result).includes("secret-token-must-not-leak"), false);
  } finally {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.base === undefined) delete process.env.AUTH_PUBLIC_BASE_URL; else process.env.AUTH_PUBLIC_BASE_URL = previous.base;
    if (previous.frontend === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = previous.frontend;
    if (previous.webhook === undefined) delete process.env.AUTH_EMAIL_WEBHOOK_URL; else process.env.AUTH_EMAIL_WEBHOOK_URL = previous.webhook;
    if (previous.mode === undefined) delete process.env.AUTH_TOKEN_DELIVERY_MODE; else process.env.AUTH_TOKEN_DELIVERY_MODE = previous.mode;
  }
});

test("测试 capture 模式经认证交付门面只产生一条脱敏回执", async () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    base: process.env.AUTH_PUBLIC_BASE_URL,
    webhook: process.env.AUTH_EMAIL_WEBHOOK_URL,
    secret: process.env.AUTH_EMAIL_WEBHOOK_SECRET,
    mode: process.env.AUTH_TOKEN_DELIVERY_MODE
  };
  process.env.NODE_ENV = "test";
  process.env.AUTH_PUBLIC_BASE_URL = "http://localhost:5173";
  process.env.AUTH_TOKEN_DELIVERY_MODE = "capture";
  delete process.env.AUTH_EMAIL_WEBHOOK_URL;
  delete process.env.AUTH_EMAIL_WEBHOOK_SECRET;
  clearCapturedVerificationDeliveriesForTest();
  try {
    const result = await deliverAuthToken({
      email: "facade-recipient@example.test",
      token: "facade-token-sentinel",
      purpose: "reset_password",
      expiresAt: new Date(Date.now() + 60_000)
    });
    assert.deepEqual(result, { delivered: true });
    const records = readCapturedVerificationDeliveriesForTest();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.purpose, "reset_password");
    assert.doesNotMatch(JSON.stringify({ result, records }), /facade-recipient|example\.test|facade-token-sentinel/);
  } finally {
    clearCapturedVerificationDeliveriesForTest();
    for (const [key, value] of [
      ["NODE_ENV", previous.nodeEnv],
      ["AUTH_PUBLIC_BASE_URL", previous.base],
      ["AUTH_EMAIL_WEBHOOK_URL", previous.webhook],
      ["AUTH_EMAIL_WEBHOOK_SECRET", previous.secret],
      ["AUTH_TOKEN_DELIVERY_MODE", previous.mode]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("生产 webhook 保持原有载荷与签名行为且响应不包含上游正文", async () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    base: process.env.AUTH_PUBLIC_BASE_URL,
    frontend: process.env.FRONTEND_URL,
    webhook: process.env.AUTH_EMAIL_WEBHOOK_URL,
    secret: process.env.AUTH_EMAIL_WEBHOOK_SECRET,
    mode: process.env.AUTH_TOKEN_DELIVERY_MODE,
    fetch: globalThis.fetch
  };
  process.env.NODE_ENV = "production";
  process.env.AUTH_PUBLIC_BASE_URL = "https://library.example.test";
  process.env.AUTH_EMAIL_WEBHOOK_URL = "https://provider.example.test/deliver";
  process.env.AUTH_EMAIL_WEBHOOK_SECRET = "production-webhook-secret";
  process.env.AUTH_TOKEN_DELIVERY_MODE = "webhook";
  let calls = 0;
  let requestBody = "";
  let requestSignature = "";
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    requestBody = String(init?.body ?? "");
    requestSignature = new Headers(init?.headers).get("x-auth-delivery-signature") ?? "";
    return new Response("raw-provider-body-sentinel", { status: 202 });
  };
  try {
    const expiresAt = new Date("2030-01-01T00:05:00.000Z");
    const result = await deliverAuthToken({
      email: "production-recipient@example.test",
      token: "production-token-sentinel",
      purpose: "verify_email",
      expiresAt
    });
    assert.deepEqual(result, { delivered: true });
    assert.equal(calls, 1);
    assert.deepEqual(JSON.parse(requestBody), {
      to: "production-recipient@example.test",
      purpose: "verify_email",
      actionUrl: "https://library.example.test/verify-email?token=production-token-sentinel",
      expiresAt: expiresAt.toISOString()
    });
    assert.equal(
      requestSignature,
      createHmac("sha256", "production-webhook-secret").update(requestBody).digest("hex")
    );
    assert.doesNotMatch(JSON.stringify(result), /raw-provider-body|production-token|production-recipient|provider\.example/);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [
      ["NODE_ENV", previous.nodeEnv],
      ["AUTH_PUBLIC_BASE_URL", previous.base],
      ["FRONTEND_URL", previous.frontend],
      ["AUTH_EMAIL_WEBHOOK_URL", previous.webhook],
      ["AUTH_EMAIL_WEBHOOK_SECRET", previous.secret],
      ["AUTH_TOKEN_DELIVERY_MODE", previous.mode]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
