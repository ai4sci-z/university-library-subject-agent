import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
  createDownloadExpertAvatar,
  createUploadExpertAvatar,
  expertAvatarContentUrl,
  MAX_EXPERT_AVATAR_UPLOAD_BYTES,
  resolveExpertAvatarUploadSanitizer,
  type ExpertAvatarUploadDependencies
} from "../src/api/expert-avatar.js";
import {
  preflightResearchImageUpload,
  verifyResearchImageSanitizedOutput
} from "../src/lib/research-image-contract.js";
import { ResearchImageSanitizerClientError } from "../src/lib/research-image-sanitizer-client.js";
import { LocalResearchImageObjectStore } from "../src/lib/research-image-store.js";
import { syntheticPng, svgDisguisedAsPng } from "./fixtures/research-image-security-fixtures.js";

const route = "/api/expert-avatar/upload";
const sourcePng = syntheticPng({ textMetadata: "raw profile metadata must be stripped" });
const sanitizedPng = syntheticPng();

function expertContext(userId = 701) {
  return Promise.resolve({
    user: { id: userId, name: "头像测试专家", role: "expert" as const },
    authMethod: "local" as const,
    requestId: "expert-avatar-test",
    clientAddressHash: "expert-avatar-address"
  });
}

function sanitizer(counter?: { value: number }) {
  return {
    async sanitize(inputValue: unknown) {
      if (counter) counter.value += 1;
      const input = inputValue as {
        bytes: Buffer;
        originalFilename: string;
        declaredMimeType: string;
        attachmentRef: string;
        pageIndex: number;
      };
      const source = preflightResearchImageUpload(input);
      return {
        sanitizedBytes: sanitizedPng,
        receipt: verifyResearchImageSanitizedOutput({
          source,
          sanitizedBytes: sanitizedPng,
          attachmentRef: input.attachmentRef,
          pageIndex: input.pageIndex,
          sanitizerVersion: "expert-avatar-test-sanitizer-v1",
          decoderVersion: "expert-avatar-test-decoder-v1"
        })
      };
    }
  };
}

function uploadRequest(body = sourcePng, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${route}`, {
    method: "POST",
    headers: {
      "content-type": "image/png",
      "content-length": String(body.length),
      "x-file-name": encodeURIComponent("专家头像.png"),
      "x-license-confirmed": "true",
      ...headers
    },
    body
  });
}

function appFor(path: string, method: "get" | "post", handler: (context: never) => unknown) {
  const app = new Hono();
  app[method](path, handler as never);
  app.onError((_error, context) => context.json({ ok: false, message: "服务器处理请求失败" }, 500));
  return app;
}

test("专家头像生产默认只解析隔离 sanitizer，缺配置 fail-closed", () => {
  assert.throws(
    () => resolveExpertAvatarUploadSanitizer({}, {}),
    (error: unknown) => error instanceof ResearchImageSanitizerClientError && error.code === "configuration"
  );
  const injected: NonNullable<ExpertAvatarUploadDependencies["sanitizer"]> = sanitizer();
  assert.equal(resolveExpertAvatarUploadSanitizer({ sanitizer: injected }, {}), injected);
});

test("头像上传先完成登录、角色和本人有效专家身份校验，再读取与清洗正文", async () => {
  const calls = { sanitize: 0, authorize: 0, bodyRead: 0 };
  const guardedRequest = () => {
    const request = uploadRequest();
    Object.defineProperty(request, "arrayBuffer", {
      value: async () => {
        calls.bodyRead += 1;
        return sourcePng.buffer.slice(sourcePng.byteOffset, sourcePng.byteOffset + sourcePng.byteLength);
      }
    });
    return request;
  };
  const handler = createUploadExpertAvatar({
    getContext: async () => ({ user: null, authMethod: null }),
    sanitizer: sanitizer({ get value() { return calls.sanitize; }, set value(value) { calls.sanitize = value; } }),
    findOwnedActiveExpert: async () => { calls.authorize += 1; return { id: 1, avatarUrl: null }; }
  });
  const unauthenticated = await appFor(route, "post", handler as never).request(guardedRequest());
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(calls, { sanitize: 0, authorize: 0, bodyRead: 0 });

  const wrongRole = createUploadExpertAvatar({
    getContext: async () => ({ user: { id: 701, name: "普通用户", role: "user" }, authMethod: "local" }),
    sanitizer: sanitizer({ get value() { return calls.sanitize; }, set value(value) { calls.sanitize = value; } }),
    findOwnedActiveExpert: async () => { calls.authorize += 1; return { id: 1, avatarUrl: null }; }
  });
  assert.equal((await appFor(route, "post", wrongRole as never).request(guardedRequest())).status, 403);
  assert.deepEqual(calls, { sanitize: 0, authorize: 0, bodyRead: 0 });

  const revoked = createUploadExpertAvatar({
    getContext: () => expertContext(),
    sanitizer: sanitizer({ get value() { return calls.sanitize; }, set value(value) { calls.sanitize = value; } }),
    findOwnedActiveExpert: async () => { calls.authorize += 1; return null; }
  });
  assert.equal((await appFor(route, "post", revoked as never).request(guardedRequest())).status, 403);
  assert.deepEqual(calls, { sanitize: 0, authorize: 1, bodyRead: 0 });
});

test("头像上传严格限制 5 MiB、准确长度、静态图片格式和许可确认", async () => {
  const calls = { value: 0 };
  const handler = createUploadExpertAvatar({
    getContext: () => expertContext(),
    sanitizer: sanitizer(calls),
    findOwnedActiveExpert: async () => ({ id: 77, avatarUrl: null }),
    bindAvatar: async () => ({ expertId: 77, previousAvatarUrl: null })
  });
  const app = appFor(route, "post", handler as never);

  const tooLarge = await app.request(uploadRequest(sourcePng, {
    "content-length": String(MAX_EXPERT_AVATAR_UPLOAD_BYTES + 1)
  }));
  assert.equal(tooLarge.status, 413);
  const wrongLength = await app.request(uploadRequest(sourcePng, {
    "content-length": String(sourcePng.length + 1)
  }));
  assert.equal(wrongLength.status, 400);
  const nonCanonicalLength = await app.request(uploadRequest(sourcePng, { "content-length": "1e3" }));
  assert.equal(nonCanonicalLength.status, 411);
  const unlicensed = await app.request(uploadRequest(sourcePng, { "x-license-confirmed": "false" }));
  assert.equal(unlicensed.status, 400);
  const chunked = await app.request(uploadRequest(sourcePng, { "transfer-encoding": "chunked" }));
  assert.equal(chunked.status, 411);
  const activeContent = await app.request(uploadRequest(svgDisguisedAsPng()));
  assert.equal(activeContent.status, 400);
  assert.equal(calls.value, 0, "请求头或容器预检失败的正文不能进入隔离 sanitizer");
});

test("清洗头像先原子发布再绑定当前专家 URL，公开 GET 只读取当前 hash", async (t) => {
  const objectRoot = await mkdtemp(join(tmpdir(), "expert-avatar-objects-"));
  t.after(() => rm(objectRoot, { recursive: true, force: true }));
  const objectStore = new LocalResearchImageObjectStore(objectRoot);
  let currentUrl: string | null = null;
  let boundHash = "";
  const upload = createUploadExpertAvatar({
    getContext: () => expertContext(),
    sanitizer: sanitizer(),
    objectStore,
    findOwnedActiveExpert: async () => ({ id: 77, avatarUrl: currentUrl }),
    bindAvatar: async (input) => {
      currentUrl = input.avatarUrl;
      boundHash = input.sha256;
      return { expertId: 77, previousAvatarUrl: input.previousAvatarUrl };
    }
  });
  const uploadResponse = await appFor(route, "post", upload as never).request(uploadRequest());
  assert.equal(uploadResponse.status, 201);
  const uploaded = await uploadResponse.json() as Record<string, unknown>;
  assert.deepEqual(uploaded, { ok: true, avatarUrl: expertAvatarContentUrl(boundHash) });
  assert.equal(currentUrl, uploaded.avatarUrl);
  assert.equal(Object.hasOwn(uploaded, "storageKey"), false);
  assert.equal(Object.hasOwn(uploaded, "sha256"), false);

  const content = createDownloadExpertAvatar({
    objectStore,
    findCurrentPublicAvatar: async (avatarUrl) => avatarUrl === currentUrl ? { expertId: 77 } : null
  });
  const contentPath = expertAvatarContentUrl(boundHash);
  const contentApp = appFor("/api/expert-avatar/:sha256/content", "get", content as never);
  const response = await contentApp.request(`http://localhost${contentPath}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("cache-control") ?? "", /public/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), sanitizedPng);

  currentUrl = null;
  assert.equal((await contentApp.request(`http://localhost${contentPath}`)).status, 404,
    "旧 hash 或停用/撤回专家的当前 URL 不再匹配时必须 404");
  assert.equal((await contentApp.request("http://localhost/api/expert-avatar/not-a-hash/content")).status, 404);
});

test("对象发布失败时不会触碰当前头像或进入数据库绑定", async () => {
  let currentUrl = "https://images.example.edu/old.png";
  let bindCalls = 0;
  const handler = createUploadExpertAvatar({
    getContext: () => expertContext(),
    sanitizer: sanitizer(),
    findOwnedActiveExpert: async () => ({ id: 77, avatarUrl: currentUrl }),
    objectStore: {
      prepareSanitizedPng(input) {
        return {
          storageKey: `image-sha256/${input.receipt.attachmentSha256.slice(0, 2)}/${input.receipt.attachmentSha256}`,
          sha256: input.receipt.attachmentSha256,
          byteSize: input.bytes.length,
          async publish() { throw new Error("fixture publish failure"); }
        };
      },
      async read() { throw new Error("not used"); }
    },
    bindAvatar: async (input) => {
      bindCalls += 1;
      const previousAvatarUrl = currentUrl;
      currentUrl = input.avatarUrl;
      return { expertId: 77, previousAvatarUrl };
    }
  });
  const response = await appFor(route, "post", handler as never).request(uploadRequest());
  assert.equal(response.status, 503);
  assert.equal(currentUrl, "https://images.example.edu/old.png");
  assert.equal(bindCalls, 0);
});
