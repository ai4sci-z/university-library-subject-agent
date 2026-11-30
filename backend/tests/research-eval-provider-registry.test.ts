import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertResearchEvalProviderDispatchCapability,
  createResearchEvalProviderDispatchCapabilityTestAdapter,
  inspectResearchEvalProviderAvailability,
  requireResearchEvalProviderDispatchCapability
} from "../src/lib/research-eval-provider-registry.ts";

function withEnvironment(name: string, value: string | undefined, run: () => void): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test("评测 provider 复用服务端模型注册表，但真实通道无幂等实证时保持禁用", () => {
  withEnvironment("DEEPSEEK_API_KEY", ["unit", "fixture"].join("-"), () => {
    assert.deepEqual(inspectResearchEvalProviderAvailability("deepseek-v4-flash"), {
      modelAlias: "deepseek-v4-flash",
      providerAlias: "deepseek_official",
      registered: true,
      allowlisted: true,
      keyConfigured: true,
      providerIdempotency: "unverified",
      externalDispatchReady: false,
      reason: "provider_idempotency_unverified"
    });
    assert.throws(
      () => requireResearchEvalProviderDispatchCapability("deepseek-v4-flash"),
      /幂等契约/
    );
  });
  assert.deepEqual(inspectResearchEvalProviderAvailability("not-a-real-model"), {
    modelAlias: "not-a-real-model",
    providerAlias: null,
    registered: false,
    allowlisted: false,
    keyConfigured: false,
    providerIdempotency: "unverified",
    externalDispatchReady: false,
    reason: "model_unregistered"
  });
});

test("只有 test 环境可签发固定 no-network 能力，伪造或串模型均被拒绝", () => {
  withEnvironment("NODE_ENV", "production", () => {
    assert.throws(() => createResearchEvalProviderDispatchCapabilityTestAdapter(), /仅允许 NODE_ENV=test/);
  });
  withEnvironment("NODE_ENV", "test", () => {
    const capability = createResearchEvalProviderDispatchCapabilityTestAdapter();
    assert.doesNotThrow(() => assertResearchEvalProviderDispatchCapability(capability, {
      providerAlias: "provider-canary-no-network",
      modelVersion: "candidate-2026-08"
    }));
    assert.throws(() => assertResearchEvalProviderDispatchCapability(capability, {
      providerAlias: "provider-canary-no-network",
      modelVersion: "different-model"
    }), /服务端签发/);
    assert.throws(() => assertResearchEvalProviderDispatchCapability({ ...capability }, {
      providerAlias: "provider-canary-no-network",
      modelVersion: "candidate-2026-08"
    }), /服务端签发/);
  });
});
