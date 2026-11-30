import { createHash, randomUUID } from "node:crypto";
import type { Context as HonoContext } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, experts } from "../db/schema.js";
import { getHonoRequestContext } from "../hono-access.js";
import { buildAuditRecord } from "../lib/audit.js";
import { activeVerifiedExpertIdentityWhere, lockActiveVerifiedExpertIdentity } from "../lib/expert-authorization.js";
import {
  preflightResearchImageUpload,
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
  LocalResearchImageObjectStore,
  researchImageObjectKey,
  ResearchImageStoreError,
  type PreparedResearchImageObject
} from "../lib/research-image-store.js";
import type { Context as AuthContext, SessionUser } from "../trpc.js";

export const MAX_EXPERT_AVATAR_UPLOAD_BYTES = 5 * 1_024 * 1_024;
const uploadPath = "/api/expert-avatar/upload";
const avatarHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const allowedImageMimes = new Set(["image/png", "image/jpeg", "image/webp"]);

class ExpertAvatarAccessError extends Error {}
class ExpertAvatarPublishError extends Error {}

type AvatarObjectStore = Pick<LocalResearchImageObjectStore, "prepareSanitizedPng" | "read">;
type OwnedExpert = { id: number; avatarUrl: string | null };
type BindAvatarInput = {
  user: SessionUser;
  context: Pick<AuthContext, "clientAddressHash" | "requestId">;
  expertId: number;
  previousAvatarUrl: string | null;
  avatarUrl: string;
  sha256: string;
};
export interface ExpertAvatarUploadDependencies {
  sanitizer?: Pick<ResearchImageSanitizer, "sanitize">;
  objectStore?: AvatarObjectStore;
  getContext?: (context: HonoContext) => Promise<AuthContext>;
  findOwnedActiveExpert?: (userId: number) => Promise<OwnedExpert | null>;
  bindAvatar?: (input: BindAvatarInput) => Promise<{ expertId: number; previousAvatarUrl: string | null }>;
}

export interface ExpertAvatarContentDependencies {
  objectStore?: AvatarObjectStore;
  findCurrentPublicAvatar?: (avatarUrl: string) => Promise<{ expertId: number } | null>;
}

export function expertAvatarContentUrl(sha256: string): string {
  const parsed = avatarHashSchema.safeParse(sha256);
  if (!parsed.success) throw new Error("专家头像摘要无效");
  return `/api/expert-avatar/${parsed.data}/content`;
}

function sourceMime(context: HonoContext): string {
  return (context.req.header("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

function declaredContentLength(context: HonoContext): number | null {
  const value = context.req.header("content-length") ?? "";
  if (!/^[1-9][0-9]*$/.test(value)) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
}

function originalFilename(context: HonoContext): string | null {
  const encoded = context.req.header("x-file-name")?.trim();
  if (!encoded || encoded.length > 4_096) return null;
  try {
    const value = decodeURIComponent(encoded).normalize("NFC");
    return value && value.length <= 255 && !/[\\/\u0000-\u001f\u007f]/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function resolveExpertAvatarUploadSanitizer(
  dependencies: ExpertAvatarUploadDependencies,
  environment: NodeJS.ProcessEnv = process.env
): Pick<ResearchImageSanitizer, "sanitize"> {
  return dependencies.sanitizer
    ?? createResearchImageSanitizerClient(loadResearchImageSanitizerClientConfig(environment));
}

async function findOwnedActiveExpert(userId: number): Promise<OwnedExpert | null> {
  const [item] = await db.select({ id: experts.id, avatarUrl: experts.avatarUrl }).from(experts)
    .where(activeVerifiedExpertIdentityWhere(userId)).limit(1);
  return item ?? null;
}

async function bindAvatar(input: BindAvatarInput) {
  return db.transaction(async (tx) => {
    const identity = await lockActiveVerifiedExpertIdentity(tx, input.user.id);
    if (!identity || identity.id !== input.expertId) throw new ExpertAvatarAccessError("当前专家身份已停用或需要重新核验");
    const [before] = await tx.select({ avatarUrl: experts.avatarUrl }).from(experts)
      .where(eq(experts.id, identity.id)).limit(1);
    if (!before) throw new ExpertAvatarAccessError("当前专家身份已停用或需要重新核验");
    await tx.update(experts).set({ avatarUrl: input.avatarUrl }).where(eq(experts.id, identity.id));
    await tx.insert(auditLogs).values(buildAuditRecord({
      actor: input.user,
      context: input.context,
      action: "expert.avatar.bind",
      targetType: "expert",
      targetId: identity.id,
      before: { avatarUrl: before.avatarUrl },
      after: { avatarUrl: input.avatarUrl, contentFingerprint: input.sha256.slice(0, 16) }
    }));
    return { expertId: identity.id, previousAvatarUrl: before.avatarUrl };
  });
}

async function findCurrentPublicAvatar(avatarUrl: string): Promise<{ expertId: number } | null> {
  const [item] = await db.select({ expertId: experts.id }).from(experts).where(and(
    eq(experts.avatarUrl, avatarUrl),
    eq(experts.isActive, true),
    eq(experts.verified, true)
  )).orderBy(experts.id).limit(1);
  return item ?? null;
}

function uploadError(context: HonoContext, error: unknown) {
  if (error instanceof ExpertAvatarAccessError) {
    return context.json({ ok: false, message: "当前专家身份已停用或需要重新核验" }, 403);
  }
  if (error instanceof ResearchImageContractError || error instanceof ResearchImageSanitizerError) {
    return context.json({ ok: false, message: "头像内容未通过安全清洗或格式校验" }, 400);
  }
  if (error instanceof ResearchImageSanitizerClientError) {
    if (error.code === "sanitize_rejected" || error.code === "invalid_request") {
      return context.json({ ok: false, message: "头像内容未通过安全清洗或格式校验" }, 400);
    }
    return context.json({ ok: false, message: "图片安全清洗服务暂时不可用" }, 503);
  }
  if (error instanceof ResearchImageStoreError) {
    if (error.category === "invalid") return context.json({ ok: false, message: "头像上传请求不合法" }, 400);
    return context.json({ ok: false, message: "头像存储服务暂时不可用" }, 503);
  }
  if (error instanceof ExpertAvatarPublishError) {
    return context.json({ ok: false, message: "头像存储服务暂时不可用，原头像已保留" }, 503);
  }
  throw error;
}

export function createUploadExpertAvatar(dependencies: ExpertAvatarUploadDependencies = {}) {
  const objectStore = dependencies.objectStore ?? new LocalResearchImageObjectStore();
  const contextLoader = dependencies.getContext ?? getHonoRequestContext;
  const findOwner = dependencies.findOwnedActiveExpert ?? findOwnedActiveExpert;
  const bind = dependencies.bindAvatar ?? bindAvatar;
  return async function uploadExpertAvatarHandler(context: HonoContext) {
    const auth = await contextLoader(context);
    if (!auth.user) return context.json({ ok: false, message: "需要登录后访问" }, 401);
    if (auth.user.role !== "expert") return context.json({ ok: false, message: "需要专家权限" }, 403);
    const owner = await findOwner(auth.user.id);
    if (!owner) return context.json({ ok: false, message: "当前专家身份已停用或需要重新核验" }, 403);

    const filename = originalFilename(context);
    const mimeType = sourceMime(context);
    const length = declaredContentLength(context);
    if (!filename || !allowedImageMimes.has(mimeType)) {
      return context.json({ ok: false, message: "只允许上传 PNG、JPEG 或 WebP" }, 400);
    }
    if (/chunked/i.test(context.req.header("transfer-encoding") ?? "")) {
      return context.json({ ok: false, message: "头像上传不支持分块传输，请提供准确的 Content-Length" }, 411);
    }
    if (length === null) {
      return context.json({ ok: false, message: "必须提供准确的 Content-Length" }, 411);
    }
    if (length > MAX_EXPERT_AVATAR_UPLOAD_BYTES) {
      return context.json({ ok: false, message: "头像超过 5 MiB 上传上限" }, 413);
    }
    if (context.req.header("x-license-confirmed")?.trim().toLowerCase() !== "true") {
      return context.json({ ok: false, message: "上传前必须确认拥有该头像的使用权" }, 400);
    }

    let sanitizer: Pick<ResearchImageSanitizer, "sanitize">;
    try {
      sanitizer = resolveExpertAvatarUploadSanitizer(dependencies);
    } catch (error) {
      return uploadError(context, error);
    }
    const bytes = Buffer.from(await context.req.arrayBuffer());
    if (bytes.length !== length) return context.json({ ok: false, message: "实际大小与 Content-Length 不一致" }, 400);

    try {
      preflightResearchImageUpload({ bytes, originalFilename: filename, declaredMimeType: mimeType });
      const attachmentRef = randomUUID();
      const artifact = await sanitizer.sanitize({
        bytes,
        originalFilename: filename,
        declaredMimeType: mimeType,
        attachmentRef,
        pageIndex: 0
      });
      const prepared: PreparedResearchImageObject = objectStore.prepareSanitizedPng({
        bytes: artifact.sanitizedBytes,
        receipt: artifact.receipt
      });
      const avatarUrl = expertAvatarContentUrl(prepared.sha256);
      let published: { created: boolean };
      try {
        published = await prepared.publish();
      } catch {
        throw new ExpertAvatarPublishError("头像对象发布失败");
      }
      // 先发布不可变内容寻址对象，再在事务中绑定。这样发布失败、进程崩溃或
      // sanitizer 异常都不可能让数据库暂时或永久指向一个不存在的头像。
      // 绑定失败最多留下可由离线引用扫描回收的孤立对象，不破坏旧头像。
      const binding = await bind({
        user: auth.user,
        context: auth,
        expertId: owner.id,
        previousAvatarUrl: owner.avatarUrl,
        avatarUrl,
        sha256: prepared.sha256
      });
      // 同一账号极少数并发上传以最后一次绑定为准。输掉绑定的请求不能谎报成功。
      const current = await findOwner(auth.user.id);
      if (!current || current.id !== binding.expertId || current.avatarUrl !== avatarUrl) {
        return context.json({ ok: false, message: "头像已被另一笔更新替换，请刷新后查看" }, 409);
      }
      return context.json({ ok: true, avatarUrl }, published.created ? 201 : 200);
    } catch (error) {
      return uploadError(context, error);
    }
  };
}

export function createDownloadExpertAvatar(dependencies: ExpertAvatarContentDependencies = {}) {
  const objectStore = dependencies.objectStore ?? new LocalResearchImageObjectStore();
  const findCurrent = dependencies.findCurrentPublicAvatar ?? findCurrentPublicAvatar;
  return async function downloadExpertAvatarHandler(context: HonoContext) {
    const parsedHash = avatarHashSchema.safeParse(context.req.param("sha256"));
    if (!parsedHash.success) return context.json({ ok: false, message: "专家头像不存在" }, 404);
    const avatarUrl = expertAvatarContentUrl(parsedHash.data);
    const current = await findCurrent(avatarUrl);
    if (!current) return context.json({ ok: false, message: "专家头像不存在" }, 404);
    try {
      const bytes = await objectStore.read(researchImageObjectKey(parsedHash.data));
      if (bytes.length < 1
        || createHash("sha256").update(bytes).digest("hex") !== parsedHash.data
        || !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return context.json({ ok: false, message: "专家头像暂时不可用" }, 409);
      }
      // 对象读取后、发送首字节前复核“仍为当前公开头像”，关闭停用/替换竞态。
      const stillCurrent = await findCurrent(avatarUrl);
      if (!stillCurrent || stillCurrent.expertId !== current.expertId) {
        return context.json({ ok: false, message: "专家头像不存在" }, 404);
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(bytes.length),
          "content-disposition": `inline; filename="expert-avatar-${parsedHash.data.slice(0, 16)}.png"`,
          "cache-control": "public, max-age=300, must-revalidate",
          etag: `"sha256-${parsedHash.data}"`,
          "x-content-type-options": "nosniff"
        }
      });
    } catch (error) {
      if (error instanceof ResearchImageStoreError && error.category === "not_found") {
        return context.json({ ok: false, message: "专家头像不存在" }, 404);
      }
      throw error;
    }
  };
}

export const uploadExpertAvatar = createUploadExpertAvatar();
export const downloadExpertAvatar = createDownloadExpertAvatar();
export { uploadPath as EXPERT_AVATAR_UPLOAD_PATH };
