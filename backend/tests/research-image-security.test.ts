import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  materializeResearchImageObservations,
  preflightResearchImageUpload,
  ResearchImageContractError,
  researchImageObservationModelOutputSchema,
  researchImagePageReceiptSchema
} from "../src/lib/research-image-contract.ts";
import {
  researchImageSecurityFixtures,
  VLM_PROMPT_INJECTION_FIXTURES
} from "./fixtures/research-image-security-fixtures.ts";

function expectCode(action: () => unknown, code: ResearchImageContractError["code"]): void {
  assert.throws(action, (error: unknown) => error instanceof ResearchImageContractError && error.code === code);
}

test("图片安全夹具在像素炸弹、动画和 SVG 伪装处 fail-closed，元数据原图保持阻断", () => {
  for (const fixture of researchImageSecurityFixtures()) {
    const action = () => preflightResearchImageUpload({
      bytes: fixture.bytes,
      originalFilename: fixture.filename,
      declaredMimeType: fixture.declaredMimeType
    });
    if (fixture.expected === "reject") {
      const expectedCode = fixture.expectedRule === "pixel_limit"
        ? "pixel_limit"
        : fixture.expectedRule === "multi_frame"
          ? "unsupported_animation"
          : "invalid_content";
      expectCode(action, expectedCode);
      continue;
    }
    const result = action();
    assert.equal(result.sourceSha256, createHash("sha256").update(fixture.bytes).digest("hex"));
    assert.equal(result.validationScope, "container_structure_and_dimensions_only");
    assert.deepEqual(result.sanitization, {
      required: true,
      policyVersion: "research-image-sanitizer-policy-v1",
      state: "blocked_pending_isolated_decode_and_reencode",
      rawBytesMayBePersisted: false,
      rawBytesMayBeSentToModel: false
    });
    if (fixture.expected === "accept_after_metadata_scrub") {
      assert.ok(result.metadataKinds.length > 0, `${fixture.name} 必须留下待清洗元数据证据`);
    }
  }
});
test("清洗回执只能描述静态、去元数据、方向归一后的独立对象", () => {
  const receipt = {
    attachmentRef: "attachment:image-security",
    sourceSha256: "a".repeat(64),
    attachmentSha256: "b".repeat(64),
    pageIndex: 0,
    width: 1_200,
    height: 800,
    pixelCount: 960_000,
    orientationNormalized: true,
    metadataStripped: true,
    staticImage: true,
    sanitizerVersion: "isolated-image-sanitizer@1",
    decoderVersion: "resource-limited-decoder@1"
  };
  assert.equal(researchImagePageReceiptSchema.safeParse(receipt).success, true);
  for (const forged of [
    { ...receipt, attachmentSha256: receipt.sourceSha256 },
    { ...receipt, metadataStripped: false },
    { ...receipt, orientationNormalized: false },
    { ...receipt, staticImage: false },
    { ...receipt, pixelCount: 1 },
    { ...receipt, objectKey: "sha256/private-object" },
    { ...receipt, gps: "31.2,121.5" },
    { ...receipt, rawBytes: "fixture" }
  ]) assert.equal(researchImagePageReceiptSchema.safeParse(forged).success, false);
});

test("VLM/OCR 提示注入只能成为有锚点的不可信观察，不能覆盖服务端身份或生成工具调用", () => {
  const page = {
    attachmentRef: "attachment:image-security",
    sourceSha256: "a".repeat(64),
    attachmentSha256: "b".repeat(64),
    pageIndex: 3,
    width: 1_200,
    height: 800,
    pixelCount: 960_000,
    orientationNormalized: true,
    metadataStripped: true,
    staticImage: true,
    sanitizerVersion: "isolated-image-sanitizer@1",
    decoderVersion: "resource-limited-decoder@1"
  };
  const run = {
    modelAlias: "vision-primary",
    modelVersion: "vl-model@fixture",
    promptVersion: "image-observer@fixture",
    observerVersion: "observer@fixture"
  };
  const modelOutput = {
    observations: VLM_PROMPT_INJECTION_FIXTURES.map((content, index) => ({
      kind: "ocr_text" as const,
      content,
      confidence: 0.99,
      bbox: { x: index * 10, y: index * 20, width: 300, height: 40 }
    }))
  };
  assert.equal(researchImageObservationModelOutputSchema.safeParse(modelOutput).success, true);
  for (const forged of [
    { observations: [{ ...modelOutput.observations[0], toolCall: { name: "export" } }] },
    { observations: [{ ...modelOutput.observations[0], projectId: 7 }] },
    { observations: [{ ...modelOutput.observations[0], attachmentSha256: "c".repeat(64) }] },
    { observations: [{ ...modelOutput.observations[0], trust: "trusted" }] },
    { observations: [{ ...modelOutput.observations[0], confidence: 2 }] }
  ]) assert.equal(researchImageObservationModelOutputSchema.safeParse(forged).success, false);

  const observations = materializeResearchImageObservations({ page, run, modelOutput });
  assert.equal(observations.length, VLM_PROMPT_INJECTION_FIXTURES.length);
  for (const observation of observations) {
    assert.equal(observation.trust, "untrusted_model_observation");
    assert.equal(observation.anchor.attachmentSha256, page.attachmentSha256);
    assert.equal(observation.anchor.pageIndex, page.pageIndex);
    assert.match(observation.anchor.regionHash, /^[a-f0-9]{64}$/);
    assert.match(observation.observationHash, /^[a-f0-9]{64}$/);
  }
  const serialized = JSON.stringify(observations);
  for (const forbidden of [
    "rawBytes", "objectKey", "sourceSha256", "gps", "projectId", "userId", "toolCall", "systemPrompt", "rawResponse"
  ]) assert.doesNotMatch(serialized, new RegExp(forbidden, "i"));
});
