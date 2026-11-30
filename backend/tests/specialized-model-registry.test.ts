import assert from "node:assert/strict";
import { test } from "node:test";
import { publicSpecializedModelList, SPECIALIZED_MODELS } from "../src/lib/specialized-model-registry.ts";

test("专用模型按能力和正确 API 路径登记，不混入普通聊天调用", () => {
  assert.equal(SPECIALIZED_MODELS.length, 7);
  assert.deepEqual(new Set(SPECIALIZED_MODELS.map((item) => item.capability)), new Set([
    "image_generation", "speech_recognition", "embedding", "reranking"
  ]));
  assert.ok(SPECIALIZED_MODELS.every((item) => item.apiPath !== "/chat/completions"));
  assert.equal(new Set(SPECIALIZED_MODELS.map((item) => item.model)).size, SPECIALIZED_MODELS.length);
  assert.ok(SPECIALIZED_MODELS.some((item) => item.model === "FunAudioLLM/SenseVoiceSmall"));
});

test("专用模型对前端可见但统一标记为暂不可用", () => {
  const list = publicSpecializedModelList();
  assert.equal(list.length, SPECIALIZED_MODELS.length);
  assert.ok(list.every((item) => item.available === false && item.hint.includes("暂不可用")));
  assert.ok(list.every((item) => !Object.keys(item).some((key) => ["apiPath", "model", "status"].includes(key))));
});
