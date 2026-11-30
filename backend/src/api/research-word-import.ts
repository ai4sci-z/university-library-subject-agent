import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import type { Context } from "hono";
import { z } from "zod";
import { getHonoRequestContext } from "../hono-access.js";
import {
  LocalResearchObjectStore,
  ResearchObjectValidationError,
  type PreparedResearchObject
} from "../lib/research-object-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import {
  activateWordImportAfterPublication,
  assertWordImportLineage,
  createOrReuseWordImportJob,
  ResearchWordStoreError
} from "../lib/research-word-store.js";

const HARD_WORD_IMPORT_BYTES = 32 * 1_024 * 1_024;
export const MAX_WORD_IMPORT_BYTES = Math.min(
  Number.isSafeInteger(Number(process.env.RESEARCH_WORD_IMPORT_MAX_BYTES)) && Number(process.env.RESEARCH_WORD_IMPORT_MAX_BYTES) > 0
    ? Number(process.env.RESEARCH_WORD_IMPORT_MAX_BYTES) : HARD_WORD_IMPORT_BYTES,
  HARD_WORD_IMPORT_BYTES
);
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const querySchema = z.object({
  projectId: z.coerce.number().int().positive(),
  manuscriptId: z.coerce.number().int().positive(),
  revisionId: z.coerce.number().int().positive()
}).strict();
const requestKeySchema = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);

function filename(c: Context): string | null {
  const encoded = c.req.header("x-file-name")?.trim();
  if (!encoded || encoded.length > 4_096) return null;
  try {
    const value = decodeURIComponent(encoded).normalize("NFC");
    return value && value.length <= 255 && value.toLowerCase().endsWith(".docx")
      && !/[\\/\u0000-\u001f\u007f]/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export interface ResearchWordImportDependencies {
  prepareObject(input: {
    sourcePath: string;
    originalFilename: string;
    declaredMimeType: string;
  }): Promise<PreparedResearchObject>;
  createJob(input: Parameters<typeof createOrReuseWordImportJob>[0]): ReturnType<typeof createOrReuseWordImportJob>;
  activateJob(input: Parameters<typeof activateWordImportAfterPublication>[0]): ReturnType<typeof activateWordImportAfterPublication>;
}

function defaultDependencies(): ResearchWordImportDependencies {
  const objectStore = new LocalResearchObjectStore();
  return {
    prepareObject: (input) => objectStore.prepareFile(input),
    createJob: createOrReuseWordImportJob,
    activateJob: activateWordImportAfterPublication
  };
}

export function createUploadResearchWordImport(
  overrides: Partial<ResearchWordImportDependencies> = {}
) {
  const dependencies = { ...defaultDependencies(), ...overrides };
  return (c: Context) => uploadResearchWordImportHandler(c, dependencies);
}

async function uploadResearchWordImportHandler(c: Context, dependencies: ResearchWordImportDependencies) {
  const ctx = await getHonoRequestContext(c);
  if (!ctx.user) return c.json({ ok: false, message: "需要登录后访问" }, 401);
  const query = querySchema.safeParse({
    projectId: c.req.query("projectId"), manuscriptId: c.req.query("manuscriptId"), revisionId: c.req.query("revisionId")
  });
  const requestKey = requestKeySchema.safeParse(c.req.header("x-idempotency-key"));
  const originalFilename = filename(c);
  const length = Number(c.req.header("content-length"));
  if (!query.success || !requestKey.success || !originalFilename) {
    return c.json({ ok: false, message: "Word 导入请求不合法" }, 400);
  }
  if ((c.req.header("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase() !== DOCX_MIME) {
    return c.json({ ok: false, message: "只允许上传 DOCX" }, 400);
  }
  if (!Number.isSafeInteger(length) || length <= 0) return c.json({ ok: false, message: "必须提供准确的 Content-Length" }, 411);
  if (length > MAX_WORD_IMPORT_BYTES) return c.json({ ok: false, message: "Word 文件超过上传上限" }, 413);
  if (/chunked/i.test(c.req.header("transfer-encoding") ?? "")) {
    return c.json({ ok: false, message: "Word 导入不支持分块传输，请提供准确的 Content-Length" }, 411);
  }
  if (c.req.header("x-license-confirmed")?.trim().toLowerCase() !== "true") {
    return c.json({ ok: false, message: "上传前必须确认拥有保存和导入该 DOCX 的权利" }, 400);
  }
  try {
    await requireProjectAccess(query.data.projectId, ctx.user.id, "write");
    // 必须在读取正文、写内容寻址对象之前验证精确 manuscript/revision 血缘。
    // 后续 createOrReuseWordImportJob 会在事务内再次加锁复核，关闭 TOCTOU。
    await assertWordImportLineage({ ...query.data, userId: ctx.user.id });
  } catch (error) {
    if (error instanceof TRPCError) {
      return c.json({ ok: false, message: error.message }, error.code === "NOT_FOUND" ? 404 : error.code === "FORBIDDEN" ? 403 : 409);
    }
    if (error instanceof ResearchWordStoreError) {
      return c.json({ ok: false, message: "Word 产物不存在" }, error.category === "not_found" ? 404 : 409);
    }
    throw error;
  }
  const bytes = Buffer.from(await c.req.arrayBuffer());
  if (bytes.length !== length) return c.json({ ok: false, message: "实际大小与 Content-Length 不一致" }, 400);
  const directory = await mkdtemp(join(tmpdir(), "subject-agent-word-import-"));
  await chmod(directory, 0o700);
  const path = join(directory, "request.docx");
  try {
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    // Preparation performs complete server-side validation in memory and does
    // not create an object-store directory. The content address is first bound
    // by the locked DB transaction; only then is the immutable object published.
    const prepared = await dependencies.prepareObject({
      sourcePath: path, originalFilename, declaredMimeType: DOCX_MIME
    });
    const result = await dependencies.createJob({
      ...query.data, requestKey: requestKey.data, createdBy: ctx.user.id,
      stored: { ...prepared, created: false }, deferPublication: true
    });
    const activeJob = await dependencies.activateJob({
      jobId: result.job.id,
      createdBy: ctx.user.id,
      expectedVersion: result.job.version,
      objectKey: prepared.objectKey,
      objectSha256: prepared.sha256,
      publish: () => prepared.publish()
    });
    return c.json({
      ok: true,
      item: {
        publicId: activeJob.publicId, projectId: activeJob.projectId,
        manuscriptId: activeJob.manuscriptId, revisionId: activeJob.revisionId,
        direction: activeJob.direction, status: activeJob.status, phase: activeJob.phase,
        version: activeJob.version, createdAt: activeJob.createdAt
      },
      idempotent: result.idempotent, reused: result.reused
    }, result.idempotent || result.reused ? 200 : 202);
  } catch (error) {
    if (error instanceof ResearchObjectValidationError) return c.json({ ok: false, message: "DOCX 内容校验失败" }, 400);
    if (error instanceof ResearchWordStoreError) {
      if (error.category === "not_found") return c.json({ ok: false, message: "Word 产物不存在" }, 404);
      if (error.category === "conflict" || error.category === "stale") return c.json({ ok: false, message: "Word 导入作业已经变化" }, 409);
      if (error.category === "invalid") return c.json({ ok: false, message: "Word 导入请求不合法" }, 400);
    }
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export const uploadResearchWordImport = createUploadResearchWordImport();
