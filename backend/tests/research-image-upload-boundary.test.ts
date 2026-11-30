import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveResearchImageUploadSanitizer,
  type ResearchImageUploadDependencies
} from "../src/api/research-image-upload.js";
import { ResearchImageSanitizerClientError } from "../src/lib/research-image-sanitizer-client.js";

const secret = "fixture-shared-secret-0123456789-abcdef";

test("生产图片上传默认只能解析 remote sanitizer client，缺配置 fail-closed", () => {
  assert.throws(
    () => resolveResearchImageUploadSanitizer({}, {}),
    (error: unknown) => error instanceof ResearchImageSanitizerClientError && error.code === "configuration"
  );
  const resolved = resolveResearchImageUploadSanitizer({}, {
    RESEARCH_IMAGE_SANITIZER_SHARED_SECRET: secret
  });
  assert.equal(typeof resolved.sanitize, "function");
});

test("测试可显式注入 sanitizer，但解析器不会静默替换该实例", () => {
  const injected: NonNullable<ResearchImageUploadDependencies["sanitizer"]> = {
    async sanitize() { throw new Error("not invoked"); }
  };
  assert.equal(resolveResearchImageUploadSanitizer({ sanitizer: injected }, {}), injected);
});
