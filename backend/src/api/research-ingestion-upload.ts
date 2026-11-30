import { open, chmod, mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import type { Context } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { researchCorpora } from "../db/schema.js";
import {
  activateResearchIngestionAfterPublication,
  createOrReuseResearchIngestion,
  ResearchIngestionRegistrationError
} from "../lib/research-ingestion-store.js";
import {
  LocalResearchObjectStore,
  RESEARCH_OBJECT_MIME_TYPES,
  ResearchObjectValidationError,
  type PreparedResearchObject,
  type ResearchObjectMimeType
} from "../lib/research-object-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { getHonoRequestContext } from "../hono-access.js";

const HARD_RESEARCH_UPLOAD_BYTES = 64 * 1_024 * 1_024;
const configuredUploadBytes = Number(process.env.RESEARCH_UPLOAD_MAX_BYTES);
export const MAX_RESEARCH_UPLOAD_BYTES = Number.isSafeInteger(configuredUploadBytes) && configuredUploadBytes > 0
  ? Math.min(configuredUploadBytes, HARD_RESEARCH_UPLOAD_BYTES)
  : HARD_RESEARCH_UPLOAD_BYTES;

const querySchema = z.object({
  projectId: z.coerce.number().int().positive(),
  corpusId: z.coerce.number().int().positive()
});
const requestKeySchema = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);

class UploadRequestError extends Error {
  constructor(public readonly status: 400 | 411 | 413, message: string) {
    super(message);
    this.name = "UploadRequestError";
  }
}

function contentLength(c: Context): number {
  if (/chunked/i.test(c.req.header("transfer-encoding") ?? "")) {
    throw new UploadRequestError(411, "研究文件上传不支持分块传输，请提供准确的 Content-Length");
  }
  const raw = c.req.header("content-length")?.trim();
  if (!raw || !/^\d+$/.test(raw)) throw new UploadRequestError(411, "研究文件上传必须提供 Content-Length");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new UploadRequestError(400, "研究文件不能为空");
  if (value > MAX_RESEARCH_UPLOAD_BYTES) throw new UploadRequestError(413, `研究文件超过 ${Math.floor(MAX_RESEARCH_UPLOAD_BYTES / 1_048_576)} MiB 上限`);
  return value;
}

function decodedFilename(c: Context): string {
  const encoded = c.req.header("x-file-name")?.trim();
  if (!encoded || encoded.length > 4_096) throw new UploadRequestError(400, "缺少有效的 x-file-name");
  let filename: string;
  try {
    filename = decodeURIComponent(encoded).normalize("NFC");
  } catch {
    throw new UploadRequestError(400, "x-file-name 不是有效的 URI 编码文件名");
  }
  if (!filename || filename.length > 255 || filename === "." || filename === ".."
    || /[\\/\u0000-\u001f\u007f]/.test(filename)) {
    throw new UploadRequestError(400, "文件名无效或包含路径信息");
  }
  return filename;
}

function declaredMimeType(c: Context): ResearchObjectMimeType {
  const mime = (c.req.header("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (!(RESEARCH_OBJECT_MIME_TYPES as readonly string[]).includes(mime)) {
    throw new UploadRequestError(400, "仅支持 UTF-8 TXT/Markdown、PDF 和 DOCX 文件");
  }
  return mime as ResearchObjectMimeType;
}

async function streamRequestToFile(c: Context, path: string, declaredLength: number) {
  const body = c.req.raw.body;
  if (!body) throw new UploadRequestError(400, "研究文件不能为空");
  const reader = body.getReader();
  const handle = await open(path, "wx", 0o600);
  let bytes = 0;
  let complete = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESEARCH_UPLOAD_BYTES) throw new UploadRequestError(413, `研究文件超过 ${Math.floor(MAX_RESEARCH_UPLOAD_BYTES / 1_048_576)} MiB 上限`);
      if (bytes > declaredLength) throw new UploadRequestError(400, "实际文件大小超过声明的 Content-Length");
      let offset = 0;
      while (offset < chunk.value.byteLength) {
        const result = await handle.write(chunk.value, offset, chunk.value.byteLength - offset);
        offset += result.bytesWritten;
      }
    }
    if (bytes !== declaredLength) throw new UploadRequestError(400, "实际文件大小与 Content-Length 不一致");
    await handle.sync();
    complete = true;
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    await handle.close();
  }
}

function registrationError(error: ResearchIngestionRegistrationError): { status: 403 | 404 | 409; message: string } {
  if (error.category === "not_found") return { status: 404, message: error.message };
  if (error.category === "forbidden") return { status: 403, message: error.message };
  return { status: 409, message: error.message };
}

export interface ResearchIngestionUploadDependencies {
  prepareObject(input: {
    sourcePath: string;
    originalFilename: string;
    declaredMimeType: string;
  }): Promise<PreparedResearchObject>;
  createJob(input: Parameters<typeof createOrReuseResearchIngestion>[0]): ReturnType<typeof createOrReuseResearchIngestion>;
  activateJob(input: Parameters<typeof activateResearchIngestionAfterPublication>[0]): ReturnType<typeof activateResearchIngestionAfterPublication>;
}

function defaultDependencies(): ResearchIngestionUploadDependencies {
  const objectStore = new LocalResearchObjectStore();
  return {
    prepareObject: (input) => objectStore.prepareFile(input),
    createJob: createOrReuseResearchIngestion,
    activateJob: activateResearchIngestionAfterPublication
  };
}

export function createUploadResearchIngestion(overrides: Partial<ResearchIngestionUploadDependencies> = {}) {
  const dependencies = { ...defaultDependencies(), ...overrides };
  return (c: Context) => uploadResearchIngestionHandler(c, dependencies);
}

async function uploadResearchIngestionHandler(c: Context, dependencies: ResearchIngestionUploadDependencies) {
  try {
    const ctx = await getHonoRequestContext(c);
    if (!ctx.user) return c.json({ ok: false, message: ctx.kicked ? "当前账号已在其他设备登录，请重新登录" : "需要登录后访问" }, 401);
    const query = querySchema.safeParse({ projectId: c.req.query("projectId"), corpusId: c.req.query("corpusId") });
    if (!query.success) return c.json({ ok: false, message: "projectId 和 corpusId 必须是正整数" }, 400);
    try {
      await requireProjectAccess(query.data.projectId, ctx.user.id, "write");
    } catch (error) {
      if (error instanceof TRPCError) {
        return c.json(
          { ok: false, message: error.message },
          error.code === "NOT_FOUND" ? 404 : error.code === "FORBIDDEN" ? 403 : 409
        );
      }
      throw error;
    }
    const [corpus] = await db.select({ status: researchCorpora.status }).from(researchCorpora).where(and(
      eq(researchCorpora.projectId, query.data.projectId),
      eq(researchCorpora.id, query.data.corpusId)
    )).limit(1);
    if (!corpus) return c.json({ ok: false, message: "科研语料库不存在" }, 404);
    if (corpus.status !== "active") return c.json({ ok: false, message: "科研语料库已归档" }, 409);

    const declaredLength = contentLength(c);
    const filename = decodedFilename(c);
    const mimeType = declaredMimeType(c);
    const key = requestKeySchema.safeParse(c.req.header("x-idempotency-key"));
    if (!key.success) return c.json({ ok: false, message: "x-idempotency-key 必须是 8–64 位安全字符" }, 400);
    if (c.req.header("x-license-confirmed")?.trim().toLowerCase() !== "true") {
      return c.json({ ok: false, message: "上传前必须确认拥有保存和研究该文件的权利" }, 400);
    }

    const temporaryDirectory = await mkdtemp(join(tmpdir(), "subject-agent-research-upload-"));
    const temporaryFile = join(temporaryDirectory, "request-body.upload");
    try {
      await chmod(temporaryDirectory, 0o700);
      await streamRequestToFile(c, temporaryFile, declaredLength);
      const prepared = await dependencies.prepareObject({
        sourcePath: temporaryFile,
        originalFilename: filename,
        declaredMimeType: mimeType
      });
      // Bind the content address durably before activation can publish it.
      const result = await dependencies.createJob({
        projectId: query.data.projectId,
        corpusId: query.data.corpusId,
        requestKey: key.data,
        license: "user-confirmed-private-upload",
        stored: { ...prepared, created: false },
        deferPublication: true,
        actor: ctx.user,
        auditContext: ctx
      });
      const activeJob = await dependencies.activateJob({
        jobId: result.job.id,
        projectId: query.data.projectId,
        corpusId: query.data.corpusId,
        actorId: ctx.user.id,
        expectedVersion: result.job.version,
        objectKey: prepared.objectKey,
        objectSha256: prepared.sha256,
        byteSize: prepared.byteSize,
        mediaType: prepared.mimeType,
        publish: () => prepared.publish()
      });
      return c.json({ ok: true, ...result, job: activeJob }, result.idempotent || result.deduplicated ? 200 : 202);
    } finally {
      await unlink(temporaryFile).catch(() => undefined);
      await rmdir(temporaryDirectory).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof UploadRequestError) return c.json({ ok: false, message: error.message }, error.status);
    if (error instanceof ResearchObjectValidationError) return c.json({ ok: false, message: error.message, category: error.category }, 400);
    if (error instanceof ResearchIngestionRegistrationError) {
      const mapped = registrationError(error);
      return c.json({ ok: false, message: mapped.message }, mapped.status);
    }
    console.error("research_ingestion_upload_failed");
    return c.json({ ok: false, message: "文件上传暂未完成，请重新上传同一文件；如持续失败请联系管理员" }, 500);
  }
}

export const uploadResearchIngestion = createUploadResearchIngestion();
