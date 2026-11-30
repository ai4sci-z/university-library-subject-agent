import assert from "node:assert/strict";
import test from "node:test";
import { researchImageProcessingDto } from "../src/api/research-images.js";

test("图片确认 DTO 仅展示与权威 registry 一致的供应商和模型别名", () => {
  assert.deepEqual(researchImageProcessingDto({}), {
    enabled: true,
    confirmationRequired: true,
    providerAlias: "siliconflow",
    modelAlias: "paddleocr-vl-1.5"
  });
  assert.deepEqual(researchImageProcessingDto({
    RESEARCH_IMAGE_MODEL_ID: "deepseek-ocr",
    RESEARCH_IMAGE_PROVIDER_ALIAS: "siliconflow",
    RESEARCH_IMAGE_MODEL_VERSION: "deepseek-ai/DeepSeek-OCR"
  }), {
    enabled: true,
    confirmationRequired: true,
    providerAlias: "siliconflow",
    modelAlias: "deepseek-ocr"
  });
});

test("供应商或模型版本与 registry 错配时确认 DTO fail-closed", () => {
  for (const environment of [
    { RESEARCH_IMAGE_PROVIDER_ALIAS: "misleading-provider" },
    { RESEARCH_IMAGE_MODEL_VERSION: "PaddlePaddle/PaddleOCR-VL-1.5@fake" },
    { RESEARCH_IMAGE_MODEL_ID: "qwen3-8b" }
  ]) {
    assert.deepEqual(researchImageProcessingDto(environment), {
      enabled: false,
      confirmationRequired: true,
      providerAlias: null,
      modelAlias: null
    });
  }
});
