import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  RESEARCH_IMAGE_MAX_BYTES,
  type ResearchImagePageReceipt
} from "./research-image-contract.js";
import type { ResearchImageSanitizedArtifact } from "./research-image-sanitizer.js";
import {
  decodeResearchImageReceiptHeader,
  RESEARCH_IMAGE_SANITIZER_HEADERS,
  RESEARCH_IMAGE_SANITIZER_SERVICE_PATH,
  signResearchImageSanitizerRequest,
  signResearchImageSanitizerResponse,
  type ResearchImageSanitizerSignedMetadata
} from "./research-image-sanitizer-service.js";

export const DEFAULT_RESEARCH_IMAGE_SANITIZER_SERVICE_URL = "http://image-sanitizer:8790" as const;

export type ResearchImageSanitizerClientErrorCode =
  | "configuration"
  | "invalid_request"
  | "sanitize_rejected"
  | "timeout"
  | "service_unavailable"
  | "invalid_response";

export class ResearchImageSanitizerClientError extends Error {
  constructor(public readonly code: ResearchImageSanitizerClientErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResearchImageSanitizerClientError";
  }
}

export interface ResearchImageSanitizerClientConfig {
  serviceUrl: string;
  sharedSecret: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface ResearchImageSanitizerClientDependencies {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  nonce?: () => string;
}

function boundedInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ResearchImageSanitizerClientError("configuration", `${name} 配置不合法`);
  }
  return value;
}

function validateServiceUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ResearchImageSanitizerClientError("configuration", "图片清洗服务 URL 配置无效");
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new ResearchImageSanitizerClientError("configuration", "图片清洗服务 URL 不能包含凭据、路径、查询或片段");
  }
  const exactComposeHttp = url.protocol === "http:" && url.hostname === "image-sanitizer" && url.port === "8790";
  if (url.protocol !== "https:" && !exactComposeHttp) {
    throw new ResearchImageSanitizerClientError("configuration", "图片清洗服务必须使用 HTTPS 或精确 compose 私网地址");
  }
  return url.origin;
}

export function loadResearchImageSanitizerClientConfig(
  environment: NodeJS.ProcessEnv = process.env
): ResearchImageSanitizerClientConfig {
  const sharedSecret = environment.RESEARCH_IMAGE_SANITIZER_SHARED_SECRET?.trim() ?? "";
  if (Buffer.byteLength(sharedSecret, "utf8") < 32 || Buffer.byteLength(sharedSecret, "utf8") > 512
    || /[\u0000-\u001f]/.test(sharedSecret)) {
    throw new ResearchImageSanitizerClientError("configuration", "图片清洗客户端共享密钥配置不合法");
  }
  return {
    serviceUrl: validateServiceUrl(environment.RESEARCH_IMAGE_SANITIZER_SERVICE_URL?.trim()
      || DEFAULT_RESEARCH_IMAGE_SANITIZER_SERVICE_URL),
    sharedSecret,
    timeoutMs: boundedInteger(environment.RESEARCH_IMAGE_SANITIZER_SERVICE_TIMEOUT_MS, 30_000, 1_000, 120_000,
      "RESEARCH_IMAGE_SANITIZER_SERVICE_TIMEOUT_MS"),
    maxResponseBytes: boundedInteger(environment.RESEARCH_IMAGE_SANITIZER_MAX_RESPONSE_BYTES, RESEARCH_IMAGE_MAX_BYTES,
      1_024, RESEARCH_IMAGE_MAX_BYTES, "RESEARCH_IMAGE_SANITIZER_MAX_RESPONSE_BYTES")
  };
}

const clientInputSchema = z.object({
  bytes: z.instanceof(Buffer),
  originalFilename: z.string().min(1).max(255),
  declaredMimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  attachmentRef: z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._:-]+$/),
  pageIndex: z.number().int().min(0).max(100_000).default(0)
}).strict();

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readBoundedResponse(response: Response, contentLength: number, maxBytes: number): Promise<Buffer> {
  if (!response.body) throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗服务没有返回 PNG 正文");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > contentLength || received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗响应超过长度上限");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (received !== contentLength) throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗响应长度不一致");
  return Buffer.concat(chunks, received);
}

function validateConfig(value: ResearchImageSanitizerClientConfig): ResearchImageSanitizerClientConfig {
  const parsed = z.object({
    serviceUrl: z.string().min(1).max(2_048),
    sharedSecret: z.string().min(32).max(512),
    timeoutMs: z.number().int().min(1).max(120_000),
    maxResponseBytes: z.number().int().min(1).max(RESEARCH_IMAGE_MAX_BYTES)
  }).strict().safeParse(value);
  if (!parsed.success) throw new ResearchImageSanitizerClientError("configuration", "图片清洗客户端配置无效");
  if (Buffer.byteLength(parsed.data.sharedSecret, "utf8") < 32 || /[\u0000-\u001f]/.test(parsed.data.sharedSecret)) {
    throw new ResearchImageSanitizerClientError("configuration", "图片清洗客户端共享密钥无效");
  }
  return { ...parsed.data, serviceUrl: validateServiceUrl(parsed.data.serviceUrl) };
}

export function createResearchImageSanitizerClient(
  configValue: ResearchImageSanitizerClientConfig = loadResearchImageSanitizerClientConfig(),
  dependencies: ResearchImageSanitizerClientDependencies = {}
): { sanitize(input: unknown): Promise<ResearchImageSanitizedArtifact> } {
  const config = validateConfig(configValue);
  const fetchImpl = dependencies.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = dependencies.now ?? Date.now;
  const nonce = dependencies.nonce ?? (() => randomBytes(16).toString("hex"));
  return Object.freeze({
    async sanitize(inputValue: unknown): Promise<ResearchImageSanitizedArtifact> {
      const input = clientInputSchema.safeParse(inputValue);
      if (!input.success || input.data.bytes.length < 1 || input.data.bytes.length > RESEARCH_IMAGE_MAX_BYTES) {
        throw new ResearchImageSanitizerClientError("invalid_request", "图片清洗客户端输入不符合严格契约");
      }
      const timestampMs = now();
      const nonceValue = nonce();
      if (!Number.isSafeInteger(timestampMs) || !/^[a-f0-9]{32}$/.test(nonceValue)) {
        throw new ResearchImageSanitizerClientError("configuration", "图片清洗客户端时钟或 nonce 生成器无效");
      }
      const filenameBase64Url = Buffer.from(input.data.originalFilename, "utf8").toString("base64url");
      const signed: ResearchImageSanitizerSignedMetadata = {
        mimeType: input.data.declaredMimeType,
        contentLength: input.data.bytes.length,
        bodySha256: sha256(input.data.bytes),
        filenameBase64Url,
        attachmentRef: input.data.attachmentRef,
        pageIndex: input.data.pageIndex,
        timestampMs,
        nonce: nonceValue
      };
      const signature = signResearchImageSanitizerRequest(config.sharedSecret, signed);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      try {
        const response = await fetchImpl(`${config.serviceUrl}${RESEARCH_IMAGE_SANITIZER_SERVICE_PATH}`, {
          method: "POST",
          headers: {
            "content-type": signed.mimeType,
            "content-length": String(signed.contentLength),
            [RESEARCH_IMAGE_SANITIZER_HEADERS.filename]: signed.filenameBase64Url,
            [RESEARCH_IMAGE_SANITIZER_HEADERS.attachmentRef]: signed.attachmentRef,
            [RESEARCH_IMAGE_SANITIZER_HEADERS.pageIndex]: String(signed.pageIndex),
            [RESEARCH_IMAGE_SANITIZER_HEADERS.timestamp]: String(signed.timestampMs),
            [RESEARCH_IMAGE_SANITIZER_HEADERS.nonce]: signed.nonce,
            [RESEARCH_IMAGE_SANITIZER_HEADERS.signature]: signature
          },
          body: input.data.bytes,
          signal: controller.signal
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          if (response.status === 422) {
            throw new ResearchImageSanitizerClientError("sanitize_rejected", "图片内容未通过隔离安全清洗");
          }
          throw new ResearchImageSanitizerClientError("service_unavailable", "图片清洗服务暂时不可用");
        }
        if ((response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase() !== "image/png") {
          await response.body?.cancel().catch(() => undefined);
          throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗服务响应 MIME 无效");
        }
        const contentLength = Number(response.headers.get("content-length"));
        if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > config.maxResponseBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗服务响应长度无效");
        }
        const receiptHeader = response.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.receipt) ?? "";
        const responseSignature = response.headers.get(RESEARCH_IMAGE_SANITIZER_HEADERS.receiptSignature) ?? "";
        const sanitizedBytes = await readBoundedResponse(response, contentLength, config.maxResponseBytes);
        const bodySha256 = sha256(sanitizedBytes);
        const expectedSignature = signResearchImageSanitizerResponse(config.sharedSecret, {
          contentLength,
          bodySha256,
          receiptHeader
        });
        if (!/^[a-f0-9]{64}$/.test(responseSignature)
          || !timingSafeEqual(Buffer.from(responseSignature, "hex"), Buffer.from(expectedSignature, "hex"))) {
          throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗服务响应签名无效");
        }
        let receipt: ResearchImagePageReceipt;
        try {
          receipt = decodeResearchImageReceiptHeader(receiptHeader);
        } catch {
          throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗服务回执无效");
        }
        if (receipt.attachmentSha256 !== bodySha256 || receipt.sourceSha256 !== signed.bodySha256
          || receipt.attachmentRef !== signed.attachmentRef || receipt.pageIndex !== signed.pageIndex
          || !sanitizedBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
          throw new ResearchImageSanitizerClientError("invalid_response", "图片清洗服务回执未绑定请求或响应");
        }
        return { receipt, sanitizedBytes };
      } catch (error) {
        if (error instanceof ResearchImageSanitizerClientError) throw error;
        const timeout = error instanceof Error && error.name === "AbortError";
        throw new ResearchImageSanitizerClientError(
          timeout ? "timeout" : "service_unavailable",
          timeout ? "图片清洗服务请求超时" : "图片清洗服务连接失败",
          { cause: error }
        );
      } finally {
        clearTimeout(timer);
      }
    }
  });
}
