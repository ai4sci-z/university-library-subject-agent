import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { z } from "zod";
import {
  RESEARCH_IMAGE_MAX_BYTES,
  ResearchImageContractError,
  researchImagePageReceiptSchema,
  type ResearchImagePageReceipt
} from "./research-image-contract.js";
import {
  createResearchImageSanitizer,
  ResearchImageSanitizerError,
  type ResearchImageSanitizer
} from "./research-image-sanitizer.js";

export const RESEARCH_IMAGE_SANITIZER_SERVICE_PROTOCOL = "research-image-sanitizer-http-v1" as const;
export const RESEARCH_IMAGE_SANITIZER_SERVICE_PATH = "/sanitize" as const;
export const RESEARCH_IMAGE_SANITIZER_HEALTH_PATH = "/healthz" as const;
export const RESEARCH_IMAGE_SANITIZER_RECEIPT_MAX_HEADER_BYTES = 4_096;

export const RESEARCH_IMAGE_SANITIZER_HEADERS = Object.freeze({
  filename: "x-image-filename-b64",
  attachmentRef: "x-image-attachment-ref",
  pageIndex: "x-image-page-index",
  timestamp: "x-image-timestamp",
  nonce: "x-image-nonce",
  signature: "x-image-signature",
  receipt: "x-image-receipt",
  receiptSignature: "x-image-receipt-signature"
} as const);

export type ResearchImageSanitizerServiceErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "invalid_request"
  | "unauthorized"
  | "too_large"
  | "unsupported_media"
  | "sanitize_failed"
  | "internal_error";

export class ResearchImageSanitizerServiceError extends Error {
  constructor(public readonly code: ResearchImageSanitizerServiceErrorCode, message: string) {
    super(message);
    this.name = "ResearchImageSanitizerServiceError";
  }
}

export interface ResearchImageSanitizerServiceConfig {
  sharedSecret: string;
  maxRequestBytes: number;
  clockSkewMs: number;
}

export interface ResearchImageSanitizerReplayGuard {
  consume(nonce: string, timestampMs: number): boolean;
}

export interface ResearchImageSanitizerServiceDependencies {
  sanitizer?: ResearchImageSanitizer;
  now?: () => number;
  replayGuard?: ResearchImageSanitizerReplayGuard;
}

const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const ATTACHMENT_REF = /^[A-Za-z0-9._:-]{1,255}$/;
const NONCE = /^[a-f0-9]{32}$/;
const SIGNATURE = /^[a-f0-9]{64}$/;

function boundedInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ResearchImageSanitizerServiceError("invalid_request", `${name} 配置不合法`);
  }
  return value;
}

export function loadResearchImageSanitizerServiceConfig(
  environment: NodeJS.ProcessEnv = process.env
): ResearchImageSanitizerServiceConfig {
  const sharedSecret = environment.RESEARCH_IMAGE_SANITIZER_SHARED_SECRET?.trim() ?? "";
  if (Buffer.byteLength(sharedSecret, "utf8") < 32 || Buffer.byteLength(sharedSecret, "utf8") > 512
    || /[\u0000-\u001f]/.test(sharedSecret)) {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片清洗服务共享密钥配置不合法");
  }
  return {
    sharedSecret,
    maxRequestBytes: boundedInteger(
      environment.RESEARCH_IMAGE_SANITIZER_MAX_REQUEST_BYTES,
      RESEARCH_IMAGE_MAX_BYTES,
      1_024,
      RESEARCH_IMAGE_MAX_BYTES,
      "RESEARCH_IMAGE_SANITIZER_MAX_REQUEST_BYTES"
    ),
    clockSkewMs: boundedInteger(
      environment.RESEARCH_IMAGE_SANITIZER_CLOCK_SKEW_MS,
      5 * 60_000,
      1_000,
      15 * 60_000,
      "RESEARCH_IMAGE_SANITIZER_CLOCK_SKEW_MS"
    )
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hmac(secret: string, canonical: string): string {
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}

export interface ResearchImageSanitizerSignedMetadata {
  mimeType: string;
  contentLength: number;
  bodySha256: string;
  filenameBase64Url: string;
  attachmentRef: string;
  pageIndex: number;
  timestampMs: number;
  nonce: string;
}

export function canonicalResearchImageSanitizerRequest(metadata: ResearchImageSanitizerSignedMetadata): string {
  return [
    RESEARCH_IMAGE_SANITIZER_SERVICE_PROTOCOL,
    "POST",
    RESEARCH_IMAGE_SANITIZER_SERVICE_PATH,
    metadata.mimeType,
    String(metadata.contentLength),
    metadata.bodySha256,
    metadata.filenameBase64Url,
    metadata.attachmentRef,
    String(metadata.pageIndex),
    String(metadata.timestampMs),
    metadata.nonce
  ].join("\n");
}

export function signResearchImageSanitizerRequest(
  secret: string,
  metadata: ResearchImageSanitizerSignedMetadata
): string {
  return hmac(secret, canonicalResearchImageSanitizerRequest(metadata));
}

export function canonicalResearchImageSanitizerResponse(input: {
  contentLength: number;
  bodySha256: string;
  receiptHeader: string;
}): string {
  return [
    RESEARCH_IMAGE_SANITIZER_SERVICE_PROTOCOL,
    "RESPONSE",
    "200",
    "image/png",
    String(input.contentLength),
    input.bodySha256,
    input.receiptHeader
  ].join("\n");
}

export function signResearchImageSanitizerResponse(
  secret: string,
  input: { contentLength: number; bodySha256: string; receiptHeader: string }
): string {
  return hmac(secret, canonicalResearchImageSanitizerResponse(input));
}

function safeSignatureEqual(actual: string, expected: string): boolean {
  if (!SIGNATURE.test(actual) || !SIGNATURE.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export function encodeResearchImageReceiptHeader(receipt: ResearchImagePageReceipt): string {
  const parsed = researchImagePageReceiptSchema.safeParse(receipt);
  if (!parsed.success) throw new ResearchImageSanitizerServiceError("internal_error", "图片清洗回执无效");
  const encoded = Buffer.from(JSON.stringify(parsed.data), "utf8").toString("base64url");
  if (Buffer.byteLength(encoded, "ascii") > RESEARCH_IMAGE_SANITIZER_RECEIPT_MAX_HEADER_BYTES) {
    throw new ResearchImageSanitizerServiceError("internal_error", "图片清洗回执超过响应头上限");
  }
  return encoded;
}

export function decodeResearchImageReceiptHeader(encoded: string): ResearchImagePageReceipt {
  if (!encoded || Buffer.byteLength(encoded, "ascii") > RESEARCH_IMAGE_SANITIZER_RECEIPT_MAX_HEADER_BYTES
    || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片清洗回执响应头无效");
  }
  let value: unknown;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片清洗回执无法解析");
  }
  const parsed = researchImagePageReceiptSchema.safeParse(value);
  if (!parsed.success) throw new ResearchImageSanitizerServiceError("invalid_request", "图片清洗回执不符合严格契约");
  return parsed.data;
}

class InMemoryReplayGuard implements ResearchImageSanitizerReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs: number, private readonly now: () => number) {}

  consume(nonce: string, timestampMs: number): boolean {
    const current = this.now();
    for (const [key, expiry] of this.seen) if (expiry <= current) this.seen.delete(key);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, Math.max(current, timestampMs) + this.ttlMs);
    return true;
  }
}

function fixedError(code: ResearchImageSanitizerServiceErrorCode, status: number): Response {
  const body = JSON.stringify({ ok: false, code });
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

function healthResponse(): Response {
  const body = JSON.stringify({ ok: true, service: "research-image-sanitizer", protocol: RESEARCH_IMAGE_SANITIZER_SERVICE_PROTOCOL });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

async function readExactRequestBody(request: Request, contentLength: number, maxBytes: number): Promise<Buffer> {
  if (!request.body) throw new ResearchImageSanitizerServiceError("invalid_request", "图片请求缺少正文");
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > contentLength || received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResearchImageSanitizerServiceError("too_large", "图片请求正文超过声明或服务上限");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (received !== contentLength) throw new ResearchImageSanitizerServiceError("invalid_request", "图片请求正文长度与声明不一致");
  return Buffer.concat(chunks, received);
}

function decodeFilename(value: string): string {
  if (!value || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片文件名请求头无效");
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64url"));
    if (!decoded || decoded.length > 255 || /[\u0000-\u001f\u007f]/.test(decoded)) throw new Error("invalid");
    return decoded;
  } catch {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片文件名无法解析");
  }
}

function parseMetadata(request: Request, body: Buffer, config: ResearchImageSanitizerServiceConfig, now: number) {
  const mimeType = (request.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (!ALLOWED_MIMES.has(mimeType)) throw new ResearchImageSanitizerServiceError("unsupported_media", "图片 MIME 不受支持");
  const contentLength = Number(request.headers.get("content-length"));
  const pageIndex = Number(request.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.pageIndex));
  const timestampMs = Number(request.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.timestamp));
  const filenameBase64Url = request.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.filename) ?? "";
  const attachmentRef = request.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.attachmentRef) ?? "";
  const nonce = request.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.nonce) ?? "";
  if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > config.maxRequestBytes
    || contentLength !== body.length || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex > 100_000
    || !Number.isSafeInteger(timestampMs) || Math.abs(now - timestampMs) > config.clockSkewMs
    || !ATTACHMENT_REF.test(attachmentRef) || !NONCE.test(nonce)) {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片清洗签名元数据无效");
  }
  const originalFilename = decodeFilename(filenameBase64Url);
  return {
    originalFilename,
    signed: {
      mimeType,
      contentLength,
      bodySha256: sha256(body),
      filenameBase64Url,
      attachmentRef,
      pageIndex,
      timestampMs,
      nonce
    } satisfies ResearchImageSanitizerSignedMetadata
  };
}

export function createResearchImageSanitizerService(
  configValue: ResearchImageSanitizerServiceConfig = loadResearchImageSanitizerServiceConfig(),
  dependencies: ResearchImageSanitizerServiceDependencies = {}
): (request: Request) => Promise<Response> {
  const config = z.object({
    sharedSecret: z.string().min(32).max(512),
    maxRequestBytes: z.number().int().min(1).max(RESEARCH_IMAGE_MAX_BYTES),
    clockSkewMs: z.number().int().min(1_000).max(15 * 60_000)
  }).strict().parse(configValue);
  if (Buffer.byteLength(config.sharedSecret, "utf8") < 32 || /[\u0000-\u001f]/.test(config.sharedSecret)) {
    throw new ResearchImageSanitizerServiceError("invalid_request", "图片清洗服务共享密钥无效");
  }
  const sanitizer = dependencies.sanitizer ?? createResearchImageSanitizer();
  const now = dependencies.now ?? Date.now;
  const replayGuard = dependencies.replayGuard ?? new InMemoryReplayGuard(config.clockSkewMs * 2, now);
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === RESEARCH_IMAGE_SANITIZER_HEALTH_PATH && !url.search && request.method === "GET") {
      return healthResponse();
    }
    if (url.pathname !== RESEARCH_IMAGE_SANITIZER_SERVICE_PATH || url.search) return fixedError("not_found", 404);
    if (request.method !== "POST") return fixedError("method_not_allowed", 405);
    const length = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 1) return fixedError("invalid_request", 411);
    if (length > config.maxRequestBytes) {
      await request.body?.cancel().catch(() => undefined);
      return fixedError("too_large", 413);
    }
    try {
      const body = await readExactRequestBody(request, length, config.maxRequestBytes);
      const parsed = parseMetadata(request, body, config, now());
      const providedSignature = request.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.signature) ?? "";
      const expectedSignature = signResearchImageSanitizerRequest(config.sharedSecret, parsed.signed);
      if (!safeSignatureEqual(providedSignature, expectedSignature)) return fixedError("unauthorized", 401);
      if (!replayGuard.consume(parsed.signed.nonce, parsed.signed.timestampMs)) return fixedError("unauthorized", 401);
      const artifact = await sanitizer.sanitize({
        bytes: body,
        originalFilename: parsed.originalFilename,
        declaredMimeType: parsed.signed.mimeType,
        attachmentRef: parsed.signed.attachmentRef,
        pageIndex: parsed.signed.pageIndex
      });
      if (artifact.receipt.sourceSha256 !== parsed.signed.bodySha256) {
        throw new ResearchImageSanitizerServiceError("internal_error", "清洗回执未绑定请求正文");
      }
      const receiptHeader = encodeResearchImageReceiptHeader(artifact.receipt);
      const outputHash = sha256(artifact.sanitizedBytes);
      if (outputHash !== artifact.receipt.attachmentSha256 || artifact.sanitizedBytes.length < 1
        || artifact.sanitizedBytes.length > RESEARCH_IMAGE_MAX_BYTES) {
        throw new ResearchImageSanitizerServiceError("internal_error", "清洗输出与回执不一致");
      }
      const responseSignature = signResearchImageSanitizerResponse(config.sharedSecret, {
        contentLength: artifact.sanitizedBytes.length,
        bodySha256: outputHash,
        receiptHeader
      });
      return new Response(new Uint8Array(artifact.sanitizedBytes), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(artifact.sanitizedBytes.length),
          [RESEARCH_IMAGE_SANITIZER_HEADERS.receipt]: receiptHeader,
          [RESEARCH_IMAGE_SANITIZER_HEADERS.receiptSignature]: responseSignature,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff"
        }
      });
    } catch (error) {
      if (error instanceof ResearchImageSanitizerServiceError) {
        if (error.code === "too_large") return fixedError("too_large", 413);
        if (error.code === "unsupported_media") return fixedError("unsupported_media", 415);
        if (error.code === "invalid_request") return fixedError("invalid_request", 400);
        return fixedError("internal_error", 500);
      }
      if (error instanceof ResearchImageSanitizerError || error instanceof ResearchImageContractError) {
        return fixedError("sanitize_failed", 422);
      }
      return fixedError("internal_error", 500);
    }
  };
}

function loadServicePort(environment: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(environment.RESEARCH_IMAGE_SANITIZER_PORT, 8_790, 1_024, 65_535,
    "RESEARCH_IMAGE_SANITIZER_PORT");
}

/** Dedicated stateless process entry. It intentionally imports no application DB or model configuration. */
export function startResearchImageSanitizerService(environment: NodeJS.ProcessEnv = process.env) {
  const handler = createResearchImageSanitizerService(loadResearchImageSanitizerServiceConfig(environment));
  return serve({
    fetch: handler,
    hostname: "0.0.0.0",
    port: loadServicePort(environment)
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = startResearchImageSanitizerService();
    const shutdown = () => server.close();
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) {
    const code = error instanceof ResearchImageSanitizerServiceError ? error.code : "startup_failed";
    console.error(`research image sanitizer service failed to start (${code})`);
    process.exitCode = 1;
  }
}
