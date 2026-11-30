import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { getHonoRequestContext } from "../hono-access.js";
import {
  preflightResearchImageUpload,
  RESEARCH_IMAGE_MAX_BYTES,
  ResearchImageContractError
} from "../lib/research-image-contract.js";
import {
  ResearchImageSanitizerError,
  type ResearchImageSanitizer
} from "../lib/research-image-sanitizer.js";
import {
  createResearchImageSanitizerClient,
  loadResearchImageSanitizerClientConfig,
  ResearchImageSanitizerClientError
} from "../lib/research-image-sanitizer-client.js";
import {
  createOrReuseResearchImageAttachment,
  loadResearchImageStorageQuota,
  LocalResearchImageObjectStore,
  ResearchImageStoreError,
  rollbackNewResearchImageAttachmentBinding,
  type ResearchImageStorageQuota
} from "../lib/research-image-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";

export const MAX_RESEARCH_IMAGE_UPLOAD_BYTES = RESEARCH_IMAGE_MAX_BYTES;

const querySchema = z.object({ projectId: z.coerce.number().int().positive() }).strict();
const requestKeySchema = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

function parseQuery(c: Context) {
  const url = new URL(c.req.url);
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== "projectId") return null;
  const parsed = querySchema.safeParse(Object.fromEntries(url.searchParams.entries()));
  return parsed.success ? parsed.data : null;
}

function filename(c: Context): string | null {
  const encoded = c.req.header("x-file-name")?.trim();
  if (!encoded || encoded.length > 4_096) return null;
  try {
    const value = decodeURIComponent(encoded).normalize("NFC");
    return value && value.length <= 255 && !/[\\/\u0000-\u001f\u007f]/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function sourceMime(c: Context): string {
  return (c.req.header("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

function uploadDto(result: Awaited<ReturnType<typeof createOrReuseResearchImageAttachment>>) {
  return {
    item: {
      publicId: result.attachment.publicId,
      projectId: result.attachment.projectId,
      kind: result.attachment.kind,
      title: result.attachment.title,
      sourceMimeType: result.attachment.sourceMimeType,
      sourceFormat: result.attachment.sourceFormat,
      displayWidth: result.attachment.displayWidth,
      displayHeight: result.attachment.displayHeight,
      pixelCount: result.attachment.pixelCount,
      status: result.attachment.status,
      version: result.attachment.version,
      createdAt: result.attachment.createdAt
    },
    page: {
      publicId: result.page.publicId,
      pageIndex: result.page.pageIndex,
      status: result.page.status,
      mediaType: result.page.mediaType,
      width: result.page.width,
      height: result.page.height,
      pixelCount: result.page.pixelCount,
      createdAt: result.page.createdAt
    },
    idempotent: result.idempotent,
    reused: result.reused
  };
}

export interface ResearchImageUploadDependencies {
  sanitizer?: Pick<ResearchImageSanitizer, "sanitize">;
  objectStore?: LocalResearchImageObjectStore;
  registerAttachment?: typeof createOrReuseResearchImageAttachment;
  rollbackAttachment?: typeof rollbackNewResearchImageAttachmentBinding;
  quota?: ResearchImageStorageQuota;
}

export function resolveResearchImageUploadSanitizer(
  dependencies: ResearchImageUploadDependencies,
  environment: NodeJS.ProcessEnv = process.env
): Pick<ResearchImageSanitizer, "sanitize"> {
  return dependencies.sanitizer
    ?? createResearchImageSanitizerClient(loadResearchImageSanitizerClientConfig(environment));
}

export function createUploadResearchImage(dependencies: ResearchImageUploadDependencies = {}) {
  const objectStore = dependencies.objectStore ?? new LocalResearchImageObjectStore();
  const registerAttachment = dependencies.registerAttachment ?? createOrReuseResearchImageAttachment;
  const rollbackAttachment = dependencies.rollbackAttachment ?? rollbackNewResearchImageAttachmentBinding;
  return async function uploadResearchImageHandler(c: Context) {
    const ctx = await getHonoRequestContext(c);
    if (!ctx.user) return c.json({ ok: false, message: "需要登录后访问" }, 401);
    const query = parseQuery(c);
    const requestKey = requestKeySchema.safeParse(c.req.header("x-idempotency-key"));
    const originalFilename = filename(c);
    const mimeType = sourceMime(c);
    const length = Number(c.req.header("content-length"));
    if (!query || !requestKey.success || !originalFilename) {
      return c.json({ ok: false, message: "图片上传请求不合法" }, 400);
    }
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) return c.json({ ok: false, message: "只允许上传 PNG、JPEG 或 WebP" }, 400);
    if (!Number.isSafeInteger(length) || length <= 0) return c.json({ ok: false, message: "必须提供准确的 Content-Length" }, 411);
    if (length > MAX_RESEARCH_IMAGE_UPLOAD_BYTES) return c.json({ ok: false, message: "图片超过上传上限" }, 413);
    if (/chunked/i.test(c.req.header("transfer-encoding") ?? "")) {
      return c.json({ ok: false, message: "图片上传不支持分块传输，请提供准确的 Content-Length" }, 411);
    }
    if (c.req.header("x-license-confirmed")?.trim().toLowerCase() !== "true") {
      return c.json({ ok: false, message: "上传前必须确认拥有保存和处理该图片的权利" }, 400);
    }
    try {
      // 项目 ACL 必须在读取任何图片正文之前完成；store 事务会再次锁成员关系关闭 TOCTOU。
      await requireProjectAccess(query.projectId, ctx.user.id, "write");
    } catch (error) {
      const code = typeof error === "object" && error !== null ? String((error as { code?: unknown }).code ?? "") : "";
      if (code === "NOT_FOUND") return c.json({ ok: false, message: "科研项目不存在" }, 404);
      if (code === "FORBIDDEN") return c.json({ ok: false, message: "当前项目角色无权上传图片" }, 403);
      if (code === "CONFLICT") return c.json({ ok: false, message: "科研项目当前不可修改" }, 409);
      throw error;
    }
    let sanitizer: Pick<ResearchImageSanitizer, "sanitize">;
    try {
      // Production always crosses the isolated sanitizer service boundary. Tests may inject a
      // deterministic sanitizer, but absence/misconfiguration can never fall back to local decode.
      sanitizer = resolveResearchImageUploadSanitizer(dependencies);
    } catch (error) {
      if (error instanceof ResearchImageSanitizerClientError) {
        return c.json({ ok: false, message: "图片安全清洗服务暂时不可用" }, 503);
      }
      throw error;
    }
    const bytes = Buffer.from(await c.req.arrayBuffer());
    if (bytes.length !== length) return c.json({ ok: false, message: "实际大小与 Content-Length 不一致" }, 400);
    const attachmentPublicId = randomUUID();
    try {
      const source = preflightResearchImageUpload({ bytes, originalFilename, declaredMimeType: mimeType });
      const artifact = await sanitizer.sanitize({
        bytes, originalFilename, declaredMimeType: mimeType,
        attachmentRef: attachmentPublicId, pageIndex: 0
      });
      // Validation is intentionally memory-only. The database binds the deterministic object key
      // and enforces project/user quota before the first filesystem write can occur.
      const prepared = objectStore.prepareSanitizedPng({ bytes: artifact.sanitizedBytes, receipt: artifact.receipt });
      const result = await registerAttachment({
        projectId: query.projectId,
        publicId: attachmentPublicId,
        requestKey: requestKey.data,
        title: originalFilename.replace(/\.(?:png|jpe?g|webp)$/i, "").slice(0, 255) || "科研图片",
        originalFilename,
        license: "uploader_confirmed_rights_v1",
        createdBy: ctx.user.id,
        source,
        receipt: artifact.receipt,
        stored: prepared,
        quota: dependencies.quota ?? loadResearchImageStorageQuota()
      });
      try {
        // Atomic content publication happens only after the transaction above committed a page
        // binding. EEXIST is verified and reused; no failure path ever unlinks a shared hash.
        await prepared.publish();
      } catch (publishError) {
        if (!result.idempotent && !result.reused) {
          await rollbackAttachment({
            projectId: result.attachment.projectId,
            attachmentId: result.attachment.id,
            pageId: result.page.id,
            publicId: result.attachment.publicId,
            inputHash: result.attachment.inputHash,
            createdBy: ctx.user.id
          }).catch(() => false);
        }
        throw publishError;
      }
      return c.json({ ok: true, ...uploadDto(result) }, result.idempotent || result.reused ? 200 : 201);
    } catch (error) {
      if (error instanceof ResearchImageContractError || error instanceof ResearchImageSanitizerError) {
        return c.json({ ok: false, message: "图片内容未通过安全清洗或格式校验" }, 400);
      }
      if (error instanceof ResearchImageSanitizerClientError) {
        if (error.code === "sanitize_rejected") {
          return c.json({ ok: false, message: "图片内容未通过安全清洗或格式校验" }, 400);
        }
        return c.json({ ok: false, message: "图片安全清洗服务暂时不可用" }, 503);
      }
      if (error instanceof ResearchImageStoreError) {
        if (error.category === "not_found") return c.json({ ok: false, message: "科研项目不存在" }, 404);
        if (error.category === "conflict" || error.category === "stale") {
          return c.json({ ok: false, message: "图片上传请求已经变化，请更换请求号或刷新后重试" }, 409);
        }
        if (error.category === "invalid" || error.category === "policy") {
          return c.json({ ok: false, message: "图片上传请求不合法" }, 400);
        }
        if (error.category === "quota") {
          return c.json({ ok: false, message: "项目或用户图片存储额度已用尽" }, 413);
        }
        if (error.category === "configuration") {
          return c.json({ ok: false, message: "图片存储服务暂时不可用" }, 503);
        }
      }
      throw error;
    }
  };
}

export const uploadResearchImage = createUploadResearchImage();
