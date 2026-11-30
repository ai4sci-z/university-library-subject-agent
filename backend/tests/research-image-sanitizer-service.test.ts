import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createResearchImageSanitizerClient,
  loadResearchImageSanitizerClientConfig,
  ResearchImageSanitizerClientError
} from "../src/lib/research-image-sanitizer-client.js";
import {
  createResearchImageSanitizerService,
  encodeResearchImageReceiptHeader,
  RESEARCH_IMAGE_SANITIZER_HEALTH_PATH,
  RESEARCH_IMAGE_SANITIZER_HEADERS,
  signResearchImageSanitizerRequest,
  signResearchImageSanitizerResponse,
  type ResearchImageSanitizerSignedMetadata
} from "../src/lib/research-image-sanitizer-service.js";
import { ResearchImageSanitizerError, type ResearchImageSanitizer } from "../src/lib/research-image-sanitizer.js";
import type { ResearchImagePageReceipt } from "../src/lib/research-image-contract.js";

const secret = "fixture-shared-secret-0123456789-abcdef";
const now = 1_786_300_000_000;
const nonce = "0123456789abcdef0123456789abcdef";

function crc32(bytes: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb8_8320 & -(crc & 1));
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function chunk(type: string, payload: Buffer): Buffer {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, payload])));
  return Buffer.concat([length, name, payload, checksum]);
}

function png(width: number, height: number, metadata = false): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(metadata ? [chunk("tEXt", Buffer.from("GPS fixture"))] : []),
    chunk("IDAT", Buffer.alloc(0)), chunk("IEND", Buffer.alloc(0))
  ]);
}

const sourceBytes = png(40, 30, true);
const sanitizedBytes = png(40, 30);
const attachmentRef = "attachment:service-fixture";

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function receipt(overrides: Partial<ResearchImagePageReceipt> = {}): ResearchImagePageReceipt {
  return {
    attachmentRef,
    attachmentSha256: hash(sanitizedBytes),
    sourceSha256: hash(sourceBytes),
    pageIndex: 0,
    width: 40,
    height: 30,
    pixelCount: 1_200,
    orientationNormalized: true,
    metadataStripped: true,
    staticImage: true,
    sanitizerVersion: "sanitizer@fixture",
    decoderVersion: "vips@fixture",
    ...overrides
  };
}

function fakeSanitizer(): ResearchImageSanitizer {
  return {
    async sanitize(inputValue) {
      const input = inputValue as { bytes: Buffer; attachmentRef: string; pageIndex: number };
      assert.deepEqual(input.bytes, sourceBytes);
      assert.equal(input.attachmentRef, attachmentRef);
      assert.equal(input.pageIndex, 0);
      return { receipt: receipt(), sanitizedBytes };
    }
  };
}

function service(sanitizer: ResearchImageSanitizer = fakeSanitizer()) {
  return createResearchImageSanitizerService(
    { sharedSecret: secret, maxRequestBytes: 1_000_000, clockSkewMs: 60_000 },
    { sanitizer, now: () => now }
  );
}

function client(fetchImpl: typeof fetch) {
  return createResearchImageSanitizerClient(
    { serviceUrl: "http://image-sanitizer:8790", sharedSecret: secret, timeoutMs: 5_000, maxResponseBytes: 1_000_000 },
    { fetch: fetchImpl, now: () => now, nonce: () => nonce }
  );
}

const clientInput = {
  bytes: sourceBytes,
  originalFilename: "相机图.png",
  declaredMimeType: "image/png" as const,
  attachmentRef,
  pageIndex: 0
};

test("内存 HTTP 闭环双向 HMAC 绑定原图元数据、清洗 PNG 和受限 receipt header", async () => {
  const handler = service();
  let requestHeaders: Headers | undefined;
  const result = await client(async (target, init) => {
    const request = new Request(target, init);
    requestHeaders = request.headers;
    return handler(request);
  }).sanitize(clientInput);
  assert.deepEqual(result.sanitizedBytes, sanitizedBytes);
  assert.deepEqual(result.receipt, receipt());
  assert.equal(hash(result.sanitizedBytes), result.receipt.attachmentSha256);
  assert.equal(requestHeaders?.get("content-length"), String(sourceBytes.length));
  assert.equal(requestHeaders?.get("content-type"), "image/png");
  assert.equal(requestHeaders?.get(RESEARCH_IMAGE_SANITIZER_HEADERS.attachmentRef), attachmentRef);
  assert.equal(requestHeaders?.get("authorization"), null, "共享密钥不得作为 bearer 或普通 header 发送");
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test("独立 service health 只返回固定协议状态，不触发 sanitizer 或泄露配置", async () => {
  let calls = 0;
  const handler = service({
    async sanitize() { calls += 1; return { receipt: receipt(), sanitizedBytes }; }
  });
  const response = await handler(new Request(`http://image-sanitizer:8790${RESEARCH_IMAGE_SANITIZER_HEALTH_PATH}`));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "research-image-sanitizer",
    protocol: "research-image-sanitizer-http-v1"
  });
  assert.equal(calls, 0);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await errorCode(await handler(new Request(
    `http://image-sanitizer:8790${RESEARCH_IMAGE_SANITIZER_HEALTH_PATH}?verbose=1`
  ))), "not_found");
});

function signedRequest(input: {
  body?: Buffer;
  mimeType?: string;
  contentLength?: number;
  timestampMs?: number;
  nonceValue?: string;
  attachment?: string;
  pageIndex?: number;
  signature?: string;
  path?: string;
  method?: string;
} = {}): Request {
  const body = input.body ?? sourceBytes;
  const mimeType = input.mimeType ?? "image/png";
  const filenameBase64Url = Buffer.from("fixture.png").toString("base64url");
  const metadata: ResearchImageSanitizerSignedMetadata = {
    mimeType,
    contentLength: input.contentLength ?? body.length,
    bodySha256: hash(body),
    filenameBase64Url,
    attachmentRef: input.attachment ?? attachmentRef,
    pageIndex: input.pageIndex ?? 0,
    timestampMs: input.timestampMs ?? now,
    nonce: input.nonceValue ?? nonce
  };
  const signature = input.signature ?? signResearchImageSanitizerRequest(secret, metadata);
  return new Request(`http://image-sanitizer:8790${input.path ?? "/sanitize"}`, {
    method: input.method ?? "POST",
    headers: {
      "content-type": mimeType,
      "content-length": String(metadata.contentLength),
      [RESEARCH_IMAGE_SANITIZER_HEADERS.filename]: filenameBase64Url,
      [RESEARCH_IMAGE_SANITIZER_HEADERS.attachmentRef]: metadata.attachmentRef,
      [RESEARCH_IMAGE_SANITIZER_HEADERS.pageIndex]: String(metadata.pageIndex),
      [RESEARCH_IMAGE_SANITIZER_HEADERS.timestamp]: String(metadata.timestampMs),
      [RESEARCH_IMAGE_SANITIZER_HEADERS.nonce]: metadata.nonce,
      [RESEARCH_IMAGE_SANITIZER_HEADERS.signature]: signature
    },
    ...(input.method === "GET" ? {} : { body })
  });
}

async function errorCode(response: Response): Promise<string> {
  const text = await response.text();
  const parsed = JSON.parse(text) as { code: string };
  assert.deepEqual(Object.keys(parsed).sort(), ["code", "ok"]);
  assert.doesNotMatch(text, /secret|fixture\.png|attachment:|GPS|sentinel/i);
  return parsed.code;
}

test("service 拒绝错误方法/路径/长度/MIME/时钟/HMAC/重放，错误固定且不反射正文", async () => {
  const handler = service();
  assert.equal(await errorCode(await handler(signedRequest({ path: "/other" }))), "not_found");
  assert.equal(await errorCode(await handler(signedRequest({ method: "GET" }))), "method_not_allowed");
  assert.equal(await errorCode(await handler(signedRequest({ contentLength: sourceBytes.length + 1 }))), "invalid_request");
  assert.equal(await errorCode(await handler(signedRequest({ mimeType: "text/html" }))), "unsupported_media");
  assert.equal(await errorCode(await handler(signedRequest({ timestampMs: now - 61_000 }))), "invalid_request");
  assert.equal(await errorCode(await handler(signedRequest({ signature: "0".repeat(64), nonceValue: "1".repeat(32) }))), "unauthorized");

  const replayNonce = "2".repeat(32);
  assert.equal((await handler(signedRequest({ nonceValue: replayNonce }))).status, 200);
  assert.equal(await errorCode(await handler(signedRequest({ nonceValue: replayNonce }))), "unauthorized");
});

test("HMAC 覆盖 MIME、正文 hash、文件名、附件、页号、时间与 nonce，字段篡改不能调用 sanitizer", async () => {
  let calls = 0;
  const sanitizer: ResearchImageSanitizer = {
    async sanitize() { calls += 1; return { receipt: receipt(), sanitizedBytes }; }
  };
  const handler = service(sanitizer);
  const original = signedRequest({ nonceValue: "3".repeat(32) });
  const baseHeaders = Object.fromEntries(original.headers.entries());
  for (const [header, value] of [
    ["content-type", "image/jpeg"],
    [RESEARCH_IMAGE_SANITIZER_HEADERS.filename, Buffer.from("other.png").toString("base64url")],
    [RESEARCH_IMAGE_SANITIZER_HEADERS.attachmentRef, "attachment:other"],
    [RESEARCH_IMAGE_SANITIZER_HEADERS.pageIndex, "1"],
    [RESEARCH_IMAGE_SANITIZER_HEADERS.timestamp, String(now + 1)],
    [RESEARCH_IMAGE_SANITIZER_HEADERS.nonce, "4".repeat(32)]
  ]) {
    const response = await handler(new Request(original.url, { method: "POST", headers: { ...baseHeaders, [header]: value }, body: sourceBytes }));
    assert.equal(await errorCode(response), "unauthorized");
  }
  const changedBody = Buffer.from(sourceBytes);
  changedBody[changedBody.length - 1] ^= 1;
  assert.equal(await errorCode(await handler(new Request(original.url, {
    method: "POST", headers: baseHeaders, body: changedBody
  }))), "unauthorized");
  assert.equal(calls, 0);
});

test("service 清洗失败只返回固定分类，不反射异常、路径或原图内容", async () => {
  const sanitizer: ResearchImageSanitizer = {
    async sanitize() {
      throw new ResearchImageSanitizerError("executor_failed", "PRIVATE_SENTINEL /tmp/source.upload GPS fixture");
    }
  };
  const response = await service(sanitizer)(signedRequest({ nonceValue: "5".repeat(32) }));
  assert.equal(response.status, 422);
  assert.equal(await errorCode(response), "sanitize_failed");
});

test("client URL 只允许 HTTPS 或精确 compose 私网 HTTP，且 secret/预算来自服务端环境", () => {
  assert.equal(loadResearchImageSanitizerClientConfig({ RESEARCH_IMAGE_SANITIZER_SHARED_SECRET: secret }).serviceUrl,
    "http://image-sanitizer:8790");
  assert.equal(loadResearchImageSanitizerClientConfig({
    RESEARCH_IMAGE_SANITIZER_SHARED_SECRET: secret,
    RESEARCH_IMAGE_SANITIZER_SERVICE_URL: "https://sanitizer.example.edu"
  }).serviceUrl, "https://sanitizer.example.edu");
  for (const serviceUrl of [
    "http://127.0.0.1:8790", "http://image-sanitizer:8791", "http://evil.invalid",
    "https://user:pass@safe.invalid", "https://safe.invalid/path", "https://safe.invalid?x=1"
  ]) assert.throws(() => loadResearchImageSanitizerClientConfig({
    RESEARCH_IMAGE_SANITIZER_SHARED_SECRET: secret,
    RESEARCH_IMAGE_SANITIZER_SERVICE_URL: serviceUrl
  }), ResearchImageSanitizerClientError);
  assert.throws(() => loadResearchImageSanitizerClientConfig({}), ResearchImageSanitizerClientError);
  assert.throws(() => loadResearchImageSanitizerClientConfig({ RESEARCH_IMAGE_SANITIZER_SHARED_SECRET: "short" }),
    ResearchImageSanitizerClientError);
});

test("client 拒绝错误状态/MIME/长度/签名/receipt/hash，且不读取或反射错误正文", async () => {
  const validReceipt = receipt();
  const validHeader = encodeResearchImageReceiptHeader(validReceipt);
  const validSignature = signResearchImageSanitizerResponse(secret, {
    contentLength: sanitizedBytes.length,
    bodySha256: hash(sanitizedBytes),
    receiptHeader: validHeader
  });
  const cases: Array<() => Response> = [
    () => new Response("PRIVATE_SERVICE_ERROR", { status: 500 }),
    () => new Response(sanitizedBytes, { status: 200, headers: {
      "content-type": "text/html", "content-length": String(sanitizedBytes.length),
      [RESEARCH_IMAGE_SANITIZER_HEADERS.receipt]: validHeader,
      [RESEARCH_IMAGE_SANITIZER_HEADERS.receiptSignature]: validSignature
    } }),
    () => new Response(sanitizedBytes, { status: 200, headers: {
      "content-type": "image/png", "content-length": String(sanitizedBytes.length + 1),
      [RESEARCH_IMAGE_SANITIZER_HEADERS.receipt]: validHeader,
      [RESEARCH_IMAGE_SANITIZER_HEADERS.receiptSignature]: validSignature
    } }),
    () => new Response(sanitizedBytes, { status: 200, headers: {
      "content-type": "image/png", "content-length": String(sanitizedBytes.length),
      [RESEARCH_IMAGE_SANITIZER_HEADERS.receipt]: validHeader,
      [RESEARCH_IMAGE_SANITIZER_HEADERS.receiptSignature]: "0".repeat(64)
    } }),
    () => {
      const wrongReceipt = encodeResearchImageReceiptHeader(receipt({ attachmentRef: "attachment:wrong" }));
      return new Response(sanitizedBytes, { status: 200, headers: {
        "content-type": "image/png", "content-length": String(sanitizedBytes.length),
        [RESEARCH_IMAGE_SANITIZER_HEADERS.receipt]: wrongReceipt,
        [RESEARCH_IMAGE_SANITIZER_HEADERS.receiptSignature]: signResearchImageSanitizerResponse(secret, {
          contentLength: sanitizedBytes.length, bodySha256: hash(sanitizedBytes), receiptHeader: wrongReceipt
        })
      } });
    }
  ];
  for (const response of cases) {
    await assert.rejects(client(async () => response()).sanitize(clientInput), (error: unknown) => {
      assert.ok(error instanceof ResearchImageSanitizerClientError);
      assert.doesNotMatch(String(error), /PRIVATE_SERVICE_ERROR|secret|attachment:wrong/);
      return true;
    });
  }
});

test("client 仅按可信 422 状态映射内容拒绝，仍不读取或反射 service 正文", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new TextEncoder().encode("PRIVATE_DECODER_ERROR")); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(client(async () => new Response(body, { status: 422 })).sanitize(clientInput),
    (error: unknown) => {
      assert.ok(error instanceof ResearchImageSanitizerClientError);
      assert.equal(error.code, "sanitize_rejected");
      assert.doesNotMatch(String(error), /PRIVATE_DECODER_ERROR/);
      return true;
    });
  assert.equal(cancelled, true);
});

test("client strict 输入在外呼前拒绝 endpoint/key/path/hash mass assignment", async () => {
  let calls = 0;
  const sanitizerClient = client(async () => { calls += 1; return new Response(null, { status: 500 }); });
  for (const forged of [
    { ...clientInput, serviceUrl: "https://evil.invalid" },
    { ...clientInput, secret: "stolen" },
    { ...clientInput, sourceSha256: "a".repeat(64) },
    { ...clientInput, outputPath: "/tmp/evil" },
    { ...clientInput, attachmentRef: "../other" }
  ]) await assert.rejects(sanitizerClient.sanitize(forged),
    (error: unknown) => error instanceof ResearchImageSanitizerClientError && error.code === "invalid_request");
  assert.equal(calls, 0);
});
