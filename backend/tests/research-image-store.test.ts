import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { preflightResearchImageUpload, verifyResearchImageSanitizedOutput } from "../src/lib/research-image-contract.ts";
import { LocalResearchImageObjectStore, loadResearchImageObservationConfig } from "../src/lib/research-image-store.ts";
import { syntheticPng } from "./fixtures/research-image-security-fixtures.ts";

test("图片观察 store 只接受服务端 registry id 与强制逐次确认策略", () => {
  assert.deepEqual(loadResearchImageObservationConfig({}), {
    providerAlias: "siliconflow",
    modelAlias: "paddleocr-vl-1.5",
    modelVersion: "PaddlePaddle/PaddleOCR-VL-1.5",
    promptVersion: "research-image-observer-prompt-v1",
    schemaContractVersion: "research-image-v1",
    observerVersion: "research-image-observer-v1",
    outboundPolicyVersion: "research-image-outbound-confirmation-v1"
  });
  assert.throws(
    () => loadResearchImageObservationConfig({ RESEARCH_IMAGE_OUTBOUND_POLICY: "allow_without_confirmation" }),
    /配置不可用/
  );
  assert.throws(() => loadResearchImageObservationConfig({ RESEARCH_IMAGE_MODEL_ID: "PaddlePaddle/PaddleOCR-VL-1.5" }), /配置不可用/);
  assert.throws(() => loadResearchImageObservationConfig({ RESEARCH_IMAGE_PROVIDER_ALIAS: "fake-provider" }), /配置不可用/);
  assert.throws(() => loadResearchImageObservationConfig({ RESEARCH_IMAGE_PROVIDER_ALIAS: "" }), /配置不可用/);
  assert.throws(() => loadResearchImageObservationConfig({ RESEARCH_IMAGE_MODEL_VERSION: "paddleocr-vl-1.5@fake" }), /配置不可用/);
  assert.throws(() => loadResearchImageObservationConfig({ RESEARCH_IMAGE_MODEL_VERSION: "" }), /配置不可用/);
  assert.equal(loadResearchImageObservationConfig({
    RESEARCH_IMAGE_MODEL_ID: "deepseek-ocr",
    RESEARCH_IMAGE_PROVIDER_ALIAS: "siliconflow",
    RESEARCH_IMAGE_MODEL_VERSION: "deepseek-ai/DeepSeek-OCR"
  }).modelVersion, "deepseek-ai/DeepSeek-OCR");
});

test("图片对象存储仅接收回执绑定的清洗 PNG，返回内容寻址对象且不泄路径", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-image-store-test-"));
  try {
    const sourceBytes = syntheticPng({ textMetadata: "fixture metadata" });
    const sanitizedBytes = syntheticPng();
    const source = preflightResearchImageUpload({
      bytes: sourceBytes, originalFilename: "fixture.png", declaredMimeType: "image/png"
    });
    const receipt = verifyResearchImageSanitizedOutput({
      source, sanitizedBytes, attachmentRef: "attachment.fixture", pageIndex: 0,
      sanitizerVersion: "fixture-sanitizer-v1", decoderVersion: "fixture-decoder-v1"
    });
    const store = new LocalResearchImageObjectStore(root);
    const prepared = store.prepareSanitizedPng({ bytes: sanitizedBytes, receipt });
    assert.equal((await readdir(root, { recursive: true })).length, 0, "prepare 必须保持内存态，DB 绑定前不能写目录");
    const published = await prepared.publish();
    const stored = { ...prepared, ...published };
    assert.match(stored.storageKey, /^image-sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
    assert.equal(stored.storageKey.includes(root), false);
    assert.deepEqual(await store.read(stored.storageKey), sanitizedBytes);
    await assert.rejects(store.putSanitizedPng({ bytes: sourceBytes, receipt }), /只能持久化/);

    const concurrent = await Promise.all([
      store.prepareSanitizedPng({ bytes: sanitizedBytes, receipt }).publish(),
      store.prepareSanitizedPng({ bytes: sanitizedBytes, receipt }).publish()
    ]);
    assert.equal(concurrent.filter((item) => item.created).length, 0, "同 hash 并发只复用既有对象，不能覆盖或重复发布");
    assert.deepEqual(await store.read(stored.storageKey), sanitizedBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
