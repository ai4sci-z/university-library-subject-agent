import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  clearCapturedVerificationDeliveriesForTest,
  createCaptureVerificationDeliveryProvider,
  createVerificationDeliveryService,
  createWebhookVerificationDeliveryProvider,
  readCapturedVerificationDeliveriesForTest,
  resolveVerificationDeliveryProvider,
  type VerificationDeliveryProvider
} from "../src/lib/verification-delivery.ts";

const previousNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (process.env.NODE_ENV === "test") clearCapturedVerificationDeliveriesForTest();
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});

const delivery = {
  channel: "email" as const,
  recipient: "privacy-sentinel@example.test",
  token: "code-token-sentinel",
  purpose: "verify_email" as const,
  expiresAt: new Date("2030-01-01T00:05:00.000Z"),
  actionUrl: "https://library.example.test/verify-email?token=code-token-sentinel"
};

test("capture adapter 只在测试环境保存不可逆回执且一次调用只投递一次", async () => {
  process.env.NODE_ENV = "test";
  clearCapturedVerificationDeliveriesForTest();
  const provider = createCaptureVerificationDeliveryProvider({ nodeEnv: "test" });
  const service = createVerificationDeliveryService({
    provider,
    fingerprintSecret: "unit-test-fingerprint-secret",
    now: () => new Date("2030-01-01T00:00:00.000Z")
  });

  const result = await service.deliver(delivery);
  assert.equal(result.delivered, true);
  assert.equal(result.providerAlias, "capture");
  assert.match(result.recipientId, /^rcpt_[a-f0-9]{24}$/);
  assert.match(result.messageId, /^msg_[a-f0-9]{24}$/);
  assert.equal(result.acceptedAt, "2030-01-01T00:00:00.000Z");

  const records = readCapturedVerificationDeliveriesForTest();
  assert.equal(records.length, 1);
  assert.deepEqual(records[0], {
    providerAlias: "capture",
    recipientId: result.recipientId,
    messageId: result.messageId,
    channel: "email",
    purpose: "verify_email",
    acceptedAt: result.acceptedAt
  });
  const serialized = JSON.stringify({ result, records });
  assert.doesNotMatch(serialized, /privacy-sentinel|example\.test|code-token-sentinel/);
});

test("生产配置 capture 时 fail closed 且不产生捕获记录", async () => {
  process.env.NODE_ENV = "production";
  const provider = resolveVerificationDeliveryProvider({
    NODE_ENV: "production",
    AUTH_TOKEN_DELIVERY_MODE: "capture",
    AUTH_PUBLIC_BASE_URL: "https://library.example.test"
  });
  const result = await createVerificationDeliveryService({
    provider,
    fingerprintSecret: "unit-test-fingerprint-secret"
  }).deliver(delivery);

  assert.equal(result.delivered, false);
  assert.equal(result.errorCode, "configuration");
  assert.equal("recipientId" in result, false);
  assert.equal("messageId" in result, false);
  process.env.NODE_ENV = "test";
  assert.equal(readCapturedVerificationDeliveriesForTest().length, 0);
});

test("webhook 模式缺少配置时使用稳定脱敏错误分类", async () => {
  const provider = resolveVerificationDeliveryProvider({
    NODE_ENV: "production",
    AUTH_TOKEN_DELIVERY_MODE: "webhook",
    AUTH_PUBLIC_BASE_URL: "https://library.example.test"
  });
  const result = await createVerificationDeliveryService({
    provider,
    fingerprintSecret: "unit-test-fingerprint-secret"
  }).deliver(delivery);
  assert.deepEqual(result, { delivered: false, providerAlias: "unavailable", errorCode: "configuration" });
});

test("未知运行环境或未知 provider mode 不会回退到可发送通道", async () => {
  for (const runtimeEnv of [
    {
      NODE_ENV: "prod",
      AUTH_EMAIL_WEBHOOK_URL: "http://provider.example.test/deliver"
    },
    {
      NODE_ENV: "production",
      AUTH_TOKEN_DELIVERY_MODE: "provider-endpoint-and-key-sentinel",
      AUTH_EMAIL_WEBHOOK_URL: "https://provider.example.test/deliver"
    }
  ]) {
    const result = await createVerificationDeliveryService({
      provider: resolveVerificationDeliveryProvider(runtimeEnv),
      fingerprintSecret: "unit-test-fingerprint-secret"
    }).deliver(delivery);
    assert.deepEqual(result, { delivered: false, providerAlias: "unavailable", errorCode: "configuration" });
    assert.doesNotMatch(JSON.stringify(result), /provider\.example|endpoint-and-key/);
  }
});

test("provider 抛出的 endpoint/key/raw body 哨兵不会进入返回结果", async () => {
  const provider: VerificationDeliveryProvider = {
    alias: "throwing-test-provider",
    async send() {
      throw new Error("https://provider.invalid secret-key raw-provider-body code-token-sentinel privacy-sentinel@example.test");
    }
  };
  const result = await createVerificationDeliveryService({
    provider,
    fingerprintSecret: "unit-test-fingerprint-secret"
  }).deliver(delivery);
  assert.equal(result.delivered, false);
  assert.equal(result.errorCode, "provider_unavailable");
  assert.doesNotMatch(JSON.stringify(result), /provider\.invalid|secret-key|raw-provider-body|code-token-sentinel|privacy-sentinel/);
});

test("webhook provider 单次调用只发送一次并仅返回哈希回执", async () => {
  let calls = 0;
  const provider = createWebhookVerificationDeliveryProvider({
    endpoint: "https://provider.example.test/deliver",
    signatureSecret: "webhook-signature-secret",
    fetchImpl: async () => {
      calls += 1;
      return new Response(null, { status: 202 });
    }
  });
  const result = await createVerificationDeliveryService({
    provider,
    fingerprintSecret: "unit-test-fingerprint-secret",
    now: () => new Date("2030-01-01T00:00:00.000Z")
  }).deliver(delivery);
  assert.equal(calls, 1);
  assert.equal(result.delivered, true);
  assert.equal(result.providerAlias, "webhook");
  assert.match(result.messageId, /^msg_[a-f0-9]{24}$/);
  assert.doesNotMatch(JSON.stringify(result), /provider\.example|webhook-signature|code-token-sentinel|privacy-sentinel/);
});
